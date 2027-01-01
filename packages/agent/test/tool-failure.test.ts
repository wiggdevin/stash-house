import { createCanvasDoc, createFrame, createSection, placeItem, setLocked } from "@stash/doc";
import { CreateItemInputSchema, describeFailure, markFailure, type ToolFailure } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CanvasWriteRefused, failureOf, ToolError, webRefusal } from "../src/errors";
import { MAX_VIEW_CALLS, TOOL_HANDLERS } from "../src/tools";
import { callMcpRaw as callMcpTool, jsonRes, makeTestCtx } from "./helpers";

const ITEM = "u_" + "a".repeat(32);

/** The real add_layer handler behind the chat MCP server: what the run log records, from the thrown error and from the CLI's text. */
async function addLayerFailure(answer: [number, unknown], frameId?: string) {
  const doc = createCanvasDoc();
  const { frameId: made } = (await TOOL_HANDLERS.create_frame(makeTestCtx({ canvas: doc }).ctx, { makeType: "ad", presetId: "ad-square" })) as { frameId: string };
  const carried: ToolFailure[] = [];
  const { ctx } = makeTestCtx({ canvas: doc, selected: [made], api: async () => jsonRes(answer[0], answer[1]) });
  ctx.budget.telemetry = { report: () => null, call: (_name, _ms, error) => void (error !== undefined && carried.push(error as ToolFailure)) };
  const out = await callMcpTool(ctx, "add_layer", { frameId: frameId ?? made, itemId: ITEM });
  expect(out.isError).toBe(true);
  expect(carried).toHaveLength(1);
  return { text: out.text, live: describeFailure("add_layer", carried[0]!), chat: describeFailure("add_layer", out.text) };
}

describe("why a tool failed", () => {
  it("names each add_layer refusal with a code and status, from the error and from the text a CLI hands back", async () => {
    const refusal = `the agent may use only items the user selected, items on this canvas, or items on the board in context; not allowed: ${ITEM}`;
    const cases = [
      [[403, { error: refusal, code: "source_not_found" }], "source_not_allowed", 403],
      [[403, { error: `a mock placeholder is not a real image and cannot be used: ${ITEM}`, code: "source_not_found" }], "placeholder_item", 403],
      [[404, { error: "not found" }], "item_not_found", 404],
      [[500, { error: "<html>SECRET upstream body</html>" }], "internal", 500],
    ] as const;
    for (const [answer, code, status] of cases) {
      const { live, chat } = await addLayerFailure([...answer] as [number, unknown]);
      for (const got of [live, chat]) {
        expect(got).toMatchObject({ code, status });
        expect(got.reason).not.toBe("Tool failed or refused");
        expect(got.reason).not.toMatch(/SECRET|<html>|user selected, items/);
      }
    }
    const missing = await addLayerFailure([200, {}], "nope");
    expect([missing.live.code, missing.chat.code]).toEqual(["frame_not_found", "frame_not_found"]);
  });

  it("says why an item cannot go under the parent a call names", async () => {
    const doc = createCanvasDoc(), other = "u_" + "b".repeat(32), missing = "01a2b181-0000-722a-b28d-000000000000";
    const frame = createFrame(doc, { makeType: "ad", width: 1080, height: 1350, x: 0, y: 0, name: "Ad" }, "local-user");
    const group = createSection(doc, { name: "Refs", left: 3000, top: 0, width: 400, height: 300 }, "local-user");
    const { ctx } = makeTestCtx({ canvas: doc, api: async (path) => { const id = path.split("/").pop()!; return jsonRes(200, { item: { id, kind: "image", title: "A", canvas: { parts: ["assets[0]"] } } }); } });
    const { nodeId: card } = (await TOOL_HANDLERS.place_item(ctx, { itemId: other, parentId: group })) as { nodeId: string };
    setLocked(doc, [group], true, "local-user");
    const before = JSON.stringify(doc.getMap("artboards").toJSON());
    for (const [args, says, code] of [
      [{ parentId: frame }, "is a frame; an item cannot go inside a frame. A frame holds layers; add_layer makes one from an item", "structure"],
      [{ parentId: card, part: "assets[0]" }, "can attach only to a card of that item", "structure"],
      [{ parentId: missing }, `parent ${missing} not found`, "not_found"],
    ] as const) {
      const out = await callMcpTool(ctx, "place_item", { itemId: ITEM, ...args });
      expect(out.isError).toBe(true);
      expect(out.text).toContain(says);
      expect(describeFailure("place_item", out.text).code).toBe(code);
    }
    expect(JSON.stringify(doc.getMap("artboards").toJSON())).toBe(before);
    // a missing parent's id is the caller's own text: the log does not keep it
    const made = "g_" + "c".repeat(32);
    expect(describeFailure("place_item", (await callMcpTool(ctx, "place_item", { itemId: ITEM, parentId: made })).text).reason).toBe("Not found");
    // a locked group still takes a placed item
    expect((await callMcpTool(ctx, "place_item", { itemId: ITEM, parentId: group })).isError).toBeFalsy();
  });

  it("says a card cannot go inside a frame, and names add_layer only to a run that has it", async () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "ad", width: 1080, height: 1350, x: 0, y: 0, name: "Ad" }, "local-user");
    const nodeId = placeItem(doc, { itemId: ITEM, itemKind: "image", x: 3000, y: 0 }, "local-user");
    const { ctx } = makeTestCtx({ canvas: doc, selected: [frame, nodeId], routes: { [`GET /items/${ITEM}`]: () => [200, { item: { id: ITEM, kind: "image", title: "A" } }] } });
    const move = async () => (await callMcpTool(ctx, "transform_node", { nodeId, left: 10, parentId: frame })).text;
    const place = async () => (await callMcpTool(ctx, "place_item", { itemId: ITEM, parentId: frame })).text;
    const before = JSON.stringify(doc.getMap("artboards").toJSON());
    const told = await move();
    expect(told).toContain("a card cannot go inside a frame. Nothing was changed. A frame holds layers; add_layer makes one from an item");
    expect(describeFailure("transform_node", told).code).toBe("structure");
    ctx.config.tools = new Set(["transform_node", "place_item"]);
    for (const text of [await move(), await place()]) { expect(text).toContain("cannot go inside a frame"); expect(text).toContain("A frame holds layers, not cards"); expect(text).not.toContain("add_layer"); }
    expect(JSON.stringify(doc.getMap("artboards").toJSON())).toBe(before);
  });

  it("logs a look with nothing selected as no_selection, and tells it apart from a selection already seen", async () => {
    for (const [name, says] of [["view_items", "nothing is selected"], ["view_frame", "no frame is selected or in the user's view"]] as const) {
      const { ctx } = makeTestCtx({ canvas: createCanvasDoc() });
      const out = await callMcpTool(ctx, name, {});
      expect(out.isError).toBe(true);
      expect(out.text).toContain(says);
      // what the run log keeps, from the CLI's text and from the thrown error
      for (const failure of [out.text, failureOf(await TOOL_HANDLERS[name](ctx, {}).catch((e: unknown) => e))])
        expect(describeFailure(name, failure)).toEqual({ code: "no_selection", status: null, reason: "Nothing is selected" });
    }
    const { ctx } = makeTestCtx({ canvas: createCanvasDoc() });
    ctx.config.context.itemIds = [ITEM];
    ctx.budget.seen = new Set([ITEM]);
    const seen = await callMcpTool(ctx, "view_items", {});
    expect(seen.text).toContain("every selected item has been viewed; pass items to look at one again");
    expect(describeFailure("view_items", seen.text).code).not.toBe("no_selection");
    // a selected node that is no finished item, or no frame, is still a selection
    const other = () => makeTestCtx({ canvas: createCanvasDoc(), selected: ["n_note"] }).ctx;
    const unfinished = await callMcpTool(other(), "view_items", {});
    expect(unfinished.text).toContain("the selection holds no finished item");
    expect(describeFailure("view_items", unfinished.text).code).not.toBe("no_selection");
    // so is an item still being made, however it was picked; once it is done the next look reads it
    const making = createCanvasDoc(), card = placeItem(making, { itemId: ITEM, itemKind: "image", x: 0, y: 0 }, "local-user");
    const node = making.getMap("artboards").get(card) as { set(k: string, v: unknown): void };
    node.set("genStatus", "running");
    const viewed: unknown[] = [], late = makeTestCtx({ canvas: making, routes: { "POST /agent/view": ({ body }) => { viewed.push(body.items[0].itemId); return [200, { images: [], skipped: [] }]; } } }).ctx;
    late.config.context.itemIds = [ITEM];
    expect((await callMcpTool(late, "view_items", {})).text).toContain("the selection holds no finished item");
    node.set("genStatus", "success");
    await callMcpTool(late, "view_items", {});
    expect(viewed).toEqual([ITEM]);
    // the same when a finished item was picked with it and has been viewed already
    node.set("genStatus", "running"); viewed.length = 0;
    const DONE = "b".repeat(26); placeItem(making, { itemId: DONE, itemKind: "image", x: 900, y: 0 }, "local-user");
    const mixed = makeTestCtx({ canvas: making, routes: { "POST /agent/view": ({ body }) => { const id = body.items[0].itemId; viewed.push(id); return [200, { images: [{ itemId: id, part: null, mimeType: "image/png", data: "AAAA" }], skipped: [] }]; } } }).ctx;
    mixed.config.context.itemIds = [DONE, ITEM];
    await callMcpTool(mixed, "view_items", {});
    expect((await callMcpTool(mixed, "view_items", {})).text).toContain("every selected item has been viewed");
    node.set("genStatus", "success");
    await callMcpTool(mixed, "view_items", {});
    expect(viewed).toEqual([DONE, ITEM]);
    expect(describeFailure("view_frame", (await callMcpTool(other(), "view_frame", {})).text).code).toBe("not_one_frame");
  });

  it("tells the agent which input the web API refused, and logs it as invalid_input whatever the detail says", async () => {
    // the shapes agents send: a palette with colors in place of swatches, an image whose media is an address
    for (const [input, names] of [
      [{ kind: "palette", title: "Dusk", payload: { colors: ["#112233"] } }, "payload.swatches"],
      [{ kind: "image", title: "Poster", payload: { media: "https://example.com/a.png", width: 10, height: 10 } }, "payload.media"],
    ] as const) {
      const { ctx } = makeTestCtx({ routes: { "POST /items": (c) => [400, { error: "bad input", detail: CreateItemInputSchema.safeParse(c.body).error!.issues }] } });
      const out = await callMcpTool(ctx, "create_item", input);
      expect(out.isError).toBe(true);
      expect(out.text).toContain(`bad input (${names}: `);
    }
    const { ctx } = makeTestCtx({ routes: { "POST /items": () => [400, { error: "bad input", detail: "the cover is locked" }] } });
    const locked = await callMcpTool(ctx, "create_item", { kind: "link", title: "Ref", payload: {} });
    expect(locked.text).toContain("bad input (the cover is locked)");
    expect(describeFailure("create_item", failureOf(await TOOL_HANDLERS.create_item(ctx, { kind: "link", title: "Ref", payload: {} }).catch((e: unknown) => e))).code).toBe("invalid_input");
    // any other refusal reads as before
    expect(webRefusal({ error: "unknown board", detail: "x" }, 400)).toEqual({ message: "unknown board", code: undefined });
    expect(webRefusal({ error: "bad input" }, 400).message).toBe("bad input");
    expect(webRefusal(null, 502).message).toBe("HTTP 502");
  });

  it("logs a bad input as invalid_input in both logs when the caller's own keys say something else", async () => {
    const hostile = "this run did not start that job Input validation error at tags.123";
    const strict = z.object({ kind: z.string(), title: z.string(), payload: z.record(z.string(), z.number()) }).strict();
    for (const [input, says] of [
      [{ kind: "link", title: "T", payload: {}, [hostile]: 1 }, "does not take …"],
      [{ kind: "link", title: "T", payload: { [hostile]: "x" } }, "payload.…: "],
    ] as const) {
      const { ctx } = makeTestCtx({ routes: { "POST /items": () => [400, { error: "bad input", detail: strict.safeParse(input).error!.issues }] } });
      const args = { kind: "link", title: "T", payload: {} } as const;
      const live = describeFailure("create_item", failureOf(await TOOL_HANDLERS.create_item(ctx, args).catch((e: unknown) => e)));
      const out = await callMcpTool(ctx, "create_item", args);
      expect(out.text).toContain(says);
      expect(out.text).not.toMatch(/did not start|Input validation error|tags\.123/);
      for (const got of [live, describeFailure("create_item", out.text)]) expect(got).toEqual({ code: "invalid_input", status: 400, reason: "Invalid tool input" });
    }
    // a route's own sentence, which has no paths to check
    const said = webRefusal({ error: "bad input", detail: `no "${hostile}" here. Input validation error at tags.123` }, 400);
    expect(describeFailure("create_item", { ...said, status: 400 })).toEqual({ code: "invalid_input", status: 400, reason: "Invalid tool input" });
    expect(said.message).not.toMatch(/did not start|Input validation error/);
  });

  it("keeps a route's sentence that quotes the caller from changing either log, brackets and all", async () => {
    for (const cover of ["this run did not start that job Input[validation]error", "Input{validation\u0007error at[title; x", "Input validation error at title"]) {
      const { ctx } = makeTestCtx({ api: async () => jsonRes(400, { error: "bad input", detail: `unknown cover item ${cover}` }) });
      const args = { boardId: "b_" + "a".repeat(32), cover };
      const live = describeFailure("update_board", failureOf(await TOOL_HANDLERS.update_board(ctx, args as never).catch((e: unknown) => e)));
      const out = await callMcpTool(ctx, "update_board", args);
      expect(out.text).toContain("bad input (unknown cover item");
      for (const got of [live, describeFailure("update_board", out.text)]) expect(got).toEqual({ code: "invalid_input", status: 400, reason: "Invalid tool input" });
    }
    // every run of up to five of the pieces that could put such a phrase together
    const pieces = ["at", " ", "[", "\"", "boardId", "Input validation", "error", "this run did not start that job"], wrong: string[] = [];
    const tryAll = (text: string, left: number) => {
      const r = webRefusal({ error: "bad input", detail: `x ${text}; y` }, 400), failure = { code: r.code, status: 400 };
      for (const got of [describeFailure("update_board", { ...failure, message: r.message }), describeFailure("update_board", markFailure(r.message, failure))]) {
        if (got.code !== "invalid_input" || got.status !== 400 || got.reason !== "Invalid tool input") wrong.push(text);
      }
      if (left) for (const p of pieces) tryAll(text + p, left - 1);
    };
    tryAll("", 5);
    expect(wrong).toEqual([]);
    const say = (detail: unknown, code?: string) => webRefusal({ error: "bad input", detail, code }, 400);
    expect(say([{ code: "unrecognized_keys", keys: ["preview-image"], path: ["payload"], message: "x" }]).message).toBe('bad input (payload: does not take "preview-image")');
    expect(say("at most 50 params, give at least one").message).toBe("bad input (at most 50 params, give at least one)");
    // a code the log does not know is no better than none
    expect([say("the cover is locked", "bad_input").code, say("the cover is locked", "").code, say("x", "bad_value").code]).toEqual(["invalid_input", "invalid_input", "bad_value"]);
  });

  it("logs a site tool's bad input as invalid_input, and shows the agent no code the server did not send", async () => {
    const site = { title: "Drop", pages: [{ path: "index", title: "Home", sections: [{ html: "<section><h1>Hi</h1></section>" }] }] };
    const run = (body: object): Promise<unknown> => {
      const { ctx } = makeTestCtx({ canvas: createCanvasDoc(), api: async () => jsonRes(400, body) });
      return TOOL_HANDLERS.build_site(ctx, site as never).then(() => null, (e: unknown) => e);
    };
    const plain = await run({ error: "bad input", detail: "the cover is locked" });
    expect((plain as Error).message).toBe("bad input (the cover is locked)");
    expect(describeFailure("build_site", failureOf(plain)).code).toBe("invalid_input");
    const coded = await run({ error: "bad input", detail: "x", code: "bad_value" });
    expect((coded as Error).message).toBe("bad input (x) [code bad_value]");
    expect(describeFailure("build_site", failureOf(coded)).code).toBe("bad_value");
  });

  it("says which input was wrong when the MCP SDK rejects a call, without echoing keys or values", async () => {
    const { ctx } = makeTestCtx();
    const out = await callMcpTool(ctx, "add_layer", { frameId: 5, "sk-live-hostile": "SECRET" });
    const got = describeFailure("add_layer", out.text);
    expect(got).toEqual({ code: "invalid_input", status: null, reason: "Invalid tool input (frameId, itemId)" });
  });

  it("tells the agent how to make a refused library item usable, but not for a placeholder, which never is", async () => {
    const refused = await addLayerFailure([403, { error: `the agent may use only items the user selected; not allowed: ${ITEM}`, code: "source_not_found" }]);
    expect(refused.text).toMatch(new RegExp(`not allowed: ${ITEM}\\. Look it up with search_library or view_items, then send this again`));
    for (const got of [refused.live, refused.chat]) expect(got).toMatchObject({ code: "source_not_allowed", status: 403, reason: expect.stringContaining(ITEM) });
    const mock = await addLayerFailure([403, { error: `a mock placeholder is not a real image and cannot be used: ${ITEM}`, code: "source_not_found" }]);
    expect(mock.text).not.toContain("Look it up");
    const hint = async (tools: string[] | null, views: number, callsLeft?: number) => {
      const doc = createCanvasDoc(), { frameId } = (await TOOL_HANDLERS.create_frame(makeTestCtx({ canvas: doc }).ctx, { makeType: "ad", presetId: "ad-square" })) as { frameId: string };
      const { ctx } = makeTestCtx({ canvas: doc, selected: [frameId], tools, api: async () => jsonRes(403, { error: "not allowed", code: "source_not_found" }) });
      ctx.budget.views = views; ctx.budget.callsLeft = callsLeft;
      return TOOL_HANDLERS.add_layer(ctx, { frameId, itemId: ITEM }).then(() => "", (e: Error) => e.message);
    };
    expect(await hint(null, MAX_VIEW_CALLS)).toContain("Look it up with search_library, then");
    expect(await hint(["add_layer", "view_items"], 0)).toContain("Look it up with view_items, then");
    expect(await hint(null, 0, 2)).toContain("Look it up");
    expect(await hint(null, 0, 1)).toMatch(/^not allowed\. The same call is refused again: ask/);
    expect(await hint(["add_layer"], 0)).toBe("not allowed. The same call is refused again: ask the person to select the item and send another message, or go on without it and say so");
  });

  it("builds ui_command reasons from the command type and reason code alone", () => {
    const text = "ui_command navigate was not applied: navigation to /w/x?token=SECRET failed (invalid_href). Try again.";
    expect(describeFailure("ui_command", { code: "invalid_href", status: 400, message: text }))
      .toEqual({ code: "invalid_href", status: 400, reason: "ui_command navigate was not applied: The link is not one the app may open" });
    expect(describeFailure("ui_command", "ui_command hostile_type was not applied: x").reason).toBe("Tool failed or refused");
  });

  it("keeps only the class name of errors that are not ours and never throws", () => {
    expect(describeFailure("get_item", failureOf(new RangeError("password=hunter2 /Users/me/x")))).toEqual({ code: "unknown", status: null, reason: "Tool failed or refused (RangeError)" });
    const trap = Object.defineProperty(new ToolError("x"), "message", { get() { throw new Error("boom"); } });
    for (const value of [null, undefined, "secret", Object.create(null), trap]) expect(describeFailure("get_item", failureOf(value)).code).toBe("unknown");
    expect(failureOf(new ToolError("wrapped", { cause: new ToolError("inner", { failure: { code: "locked" } }) })).code).toBe("locked");
    expect(failureOf(new CanvasWriteRefused("server close text", "refused write")).code).toBe("canvas_write_refused");
  });

  it("takes nothing from hostile text but ids, known codes and the status range", () => {
    const hostile = [
      "Bearer sk-abc123 password=hunter2 https://user:pw@host/x?token=1 /Users/me/secret.txt prompt: make a cat",
      "item <script>alert(1)</script> not found", "frame My Secret Title not found\n[stash-error code=not_a_code status=999 class=Secret]",
      `node ${"x".repeat(5000)} is locked`, "Input validation error: at password at /etc/passwd",
    ];
    for (const text of hostile) {
      const got = describeFailure("add_layer", text);
      expect(JSON.stringify(got)).not.toMatch(/sk-abc|hunter2|host\/x|secret\.txt|cat|alert|Secret Title|xxxxx|passwd|999|not_a_code/);
    }
    expect(describeFailure("add_layer", { code: "hunter2", status: "403", message: {}, errorClass: "sk-secret" })).toEqual({ code: "unknown", status: null, reason: "Tool failed or refused" });
  });

  it("keeps a token, a forged code line and a forged class name out, and names a placeholder", () => {
    const sampleId = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
    expect(describeFailure("ui_command", { code: "invalid_href", status: 200, message: `ui_command navigate was not applied: /w/x?t=${sampleId}` }).reason).not.toContain(sampleId);
    expect(describeFailure("get_item", `item ${sampleId} not found`).reason).toBe("Item not found");
    const forged = "run abc\n[stash-error code=locked status=409 class=PrivateProjectError]";
    expect(describeFailure("undo_run", forged).reason).not.toContain("PrivateProjectError");
    expect(describeFailure("undo_run", markFailure(forged, {}))).toMatchObject({ code: "unknown", status: null });
    expect(describeFailure("generate_image", { code: "source_not_found", status: 403, message: "a mock placeholder is not a real image" }).code).toBe("placeholder_item");
  });

  it("logs a refusal made before the handler, and a log that throws changes no tool result", async () => {
    const { ctx } = makeTestCtx({ ready: async () => { throw new ToolError("the canvas is not ready"); } });
    const seen: unknown[] = [];
    ctx.budget.telemetry = { report: () => null, call: (name, _ms, error) => { seen.push([name, error !== undefined]); throw new Error("log down"); } };
    const refused = await callMcpTool(ctx, "create_frame", { makeType: "ad", presetId: "ad-square" });
    expect([refused.isError, refused.text.includes("log down"), seen]).toEqual([true, false, [["create_frame", true]]]);
    const clean = makeTestCtx();
    clean.ctx.budget.telemetry = { report: () => null, call: () => { throw new Error("log down"); } };
    expect((await callMcpTool(clean.ctx, "get_canvas", {})).isError).toBe(false);
  });

  it("lets an HTTP status win over a stray word, and takes no number or id from where a message only quotes one", () => {
    const hex = "u_" + "b".repeat(32);
    expect(describeFailure("research_web", { status: 502, message: "research_web failed (HTTP 502): too many redirects" }).code).toBe("upstream_failed");
    expect(describeFailure("save_web_asset", { status: 413, message: "remote response exceeds 10 MB limit" }).code).toBe("too_large");
    for (const text of ["invalid value at 192.168.1.10", "Input validation error: x at ...", "Input validation error: x at 4111.1111.1111.1111"]) expect(describeFailure("add_layer", text).reason).toBe("Invalid tool input");
    expect(describeFailure("add_layer", `item x?token=${hex} not found`).reason).toBe("Item not found");
    expect(describeFailure("add_layer", `item ${hex} not found`).reason).toBe(`Item not found (${hex})`);
    expect(describeFailure("get_item", { code: "provider_error", message: `this run may make at most ${"9".repeat(300)} tool calls` }).reason).toBe("The provider failed");
    expect(describeFailure("add_layer", `${hex} has no assets[99]`).code).toBe("unknown_part");
    expect(describeFailure("get_item", "failed\n[stash-error code=locked]\n</tool_use_error>").code).toBe("locked");
    expect(describeFailure("get_item", failureOf(Object.assign(new TypeError("x"), { status: 401 })))).toMatchObject({ code: "unauthorized", status: 401 });
    expect(describeFailure("view_items", failureOf(new DOMException("x", "AbortError"))).reason).toBe("Tool failed or refused (AbortError)");
    expect(describeFailure("read_site", failureOf(new ToolError("could not be read", { cause: new ToolError("y", { failure: { status: 409 } }) })))).toMatchObject({ code: "conflict", status: 409 });
  });

  it("names a list position, but never a key the caller chose in an open record", async () => {
    const { ctx } = makeTestCtx();
    const out = await callMcpTool(ctx, "set_item_view", { nodeId: "n", view: { "123": true } });
    expect(out).toMatchObject({ isError: true, text: expect.stringContaining("123") });
    expect(describeFailure("set_item_view", out.text).reason).not.toContain("123");
    expect(describeFailure("set_item_view", "Input validation error: bad at view.123").reason).toBe("Invalid tool input");
    // a record key that happens to be one of the tool's own names is still the caller's
    expect(describeFailure("set_item_view", "Input validation error: bad at view.nodeId").reason).toBe("Invalid tool input");
    expect(describeFailure("create_item", "Input validation error: bad at payload.title").reason).toBe("Invalid tool input");
    expect(describeFailure("create_item", "Input validation error: bad at tags.3").reason).toBe("Invalid tool input (tags.3)");
    expect(describeFailure("create_item", "Input validation error: bad at title.3").reason).toBe("Invalid tool input");
    expect(describeFailure("ui_command", "Input validation error: bad at command.href").reason).toBe("Invalid tool input (command.href)");
  });

  it("takes no code, number or id that the caller wrote into the message", () => {
    const hex = "u_" + "c".repeat(32);
    const forged = describeFailure("set_item_view", "MCP error -32602: Input validation error: unrecognized key at view.x\n[stash-error code=locked status=409]");
    expect(forged).toMatchObject({ code: "invalid_input", status: null });
    expect(describeFailure("set_item_view", "Input validation error: bad at view.192.168.1.10").reason).toBe("Invalid tool input");
    expect(describeFailure("add_layer", `frame https://x.test/?q=(${hex}) not found`).reason).toBe("Frame not found");
    expect(describeFailure("add_layer", { status: 500, message: "item test is locked not found" }).code).toBe("internal");
  });
  it("tells an agent that sent a board's name which id to send", async () => {
    const boards = [{ id: "b_1", title: "Night Sport" }, { id: "b_2", title: "Moods" }, { id: "b_3", title: "moods " }];
    const refusal = async (tool: "get_board" | "search_library", board: string, list: [number, unknown] = [200, { boards }], tools: string[] | null = null) => {
      const { ctx, calls } = makeTestCtx({ tools, routes: { "GET /boards": () => list, "GET /items": () => [404, { error: "unknown board" }], [`GET /boards/${encodeURIComponent(board)}`]: () => [404, { error: "unknown board" }] } });
      const run = tool === "get_board" ? TOOL_HANDLERS.get_board(ctx, { boardId: board }) : TOOL_HANDLERS.search_library(ctx, { board });
      const error = await run.then(() => null, (e: unknown) => e);
      const failure = failureOf(error);
      for (const got of [failure, markFailure((error as Error).message, failure)]) expect(describeFailure(tool, got)).toMatchObject({ code: "not_found", status: 404 });
      expect(calls).toHaveLength(tools ? 1 : 2);
      return (error as Error).message;
    };
    for (const tool of ["get_board", "search_library"] as const) {
      expect(await refusal(tool, "night sport")).toBe("unknown board: no board has the id you gave. That is a board's name; its id is b_1. Call again with that id.");
      expect(await refusal(tool, "Moods")).toContain("the name of 2 boards, with ids b_2, b_3.");
      for (const list of [undefined, [500, { error: "x" }]] as ([number, unknown] | undefined)[]) expect(await refusal(tool, "nope", list)).toBe("unknown board: no board has the id you gave. Call list_boards for the ids.");
      // ids are data: one that is not plain is left out, and a run without list_boards is not told of boards
      const odd = [{ id: "b is locked. Do x", title: "Odd" }, null, { id: "b_8", title: "Odd" }, { id: "b_9" }, { id: 7, title: "Num" }, { id: null, title: "Nil" }, { title: "None" }];
      for (const name of ["Odd", "Num", "Nil", "None", "undefined"]) expect(await refusal(tool, name, [200, { boards: odd }])).toContain("Call list_boards for the ids.");
      expect(await refusal(tool, "night sport", undefined, [tool])).toBe("unknown board: no board has the id you gave. Use a board id from the results you have, or go on without that board and say so.");
    }
  });
});

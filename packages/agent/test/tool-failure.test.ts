import { createCanvasDoc } from "@stash/doc";
import { describeFailure, markFailure, type ToolFailure } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { CanvasWriteRefused, failureOf, ToolError } from "../src/errors";
import { TOOL_HANDLERS } from "../src/tools";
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
    const refusal = async (tool: "get_board" | "search_library", board: string, list: [number, unknown] = [200, { boards }]) => {
      const { ctx, calls } = makeTestCtx({ routes: { "GET /boards": () => list, "GET /items": () => [404, { error: "unknown board" }], [`GET /boards/${encodeURIComponent(board)}`]: () => [404, { error: "unknown board" }] } });
      const run = tool === "get_board" ? TOOL_HANDLERS.get_board(ctx, { boardId: board }) : TOOL_HANDLERS.search_library(ctx, { board });
      const error = await run.then(() => null, (e: unknown) => e);
      expect(describeFailure(tool, failureOf(error))).toMatchObject({ code: "not_found", status: 404 });
      expect(calls).toHaveLength(2);
      return (error as Error).message;
    };
    for (const tool of ["get_board", "search_library"] as const) {
      expect(await refusal(tool, "night sport")).toBe("unknown board: no board has the id you gave. That is a board's name; its id is b_1. Call again with that id.");
      expect(await refusal(tool, "Moods")).toContain("the name of 2 boards, with ids b_2, b_3.");
      for (const list of [undefined, [500, { error: "x" }]] as ([number, unknown] | undefined)[]) expect(await refusal(tool, "nope", list)).toBe("unknown board: no board has the id you gave. Call list_boards for the ids.");
    }
  });
});

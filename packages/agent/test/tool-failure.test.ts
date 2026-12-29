import { createCanvasDoc } from "@stash/doc";
import { describeFailure, type ToolFailure } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { CanvasWriteRefused, failureOf, ToolError } from "../src/errors";
import { TOOL_HANDLERS } from "../src/tools";
import { callMcpTool, jsonRes, makeTestCtx } from "./helpers";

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

  it("builds ui_command reasons from the command type and reason code alone", () => {
    const text = "ui_command navigate was not applied: navigation to /w/x?token=SECRET failed (invalid_href). Try again.";
    expect(describeFailure("ui_command", { code: "invalid_href", status: 400, message: text }))
      .toEqual({ code: "invalid_href", status: 400, reason: "ui_command navigate was not applied: The link is not one the app may open" });
    expect(describeFailure("ui_command", "ui_command hostile_type was not applied: x").reason).toBe("Tool failed or refused");
  });

  it("keeps only the class name of errors that are not ours and never throws", () => {
    class RangeishError extends Error {}
    expect(describeFailure("get_item", failureOf(new RangeishError("password=hunter2 /Users/me/x")))).toEqual({ code: "unknown", status: null, reason: "Tool failed or refused (RangeishError)" });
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
});

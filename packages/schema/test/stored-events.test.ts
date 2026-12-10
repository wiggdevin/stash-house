/** S4a-1 decision 7: stored chat events are read item by item; a later release's tool becomes tool_other. */
import { describe, expect, it } from "vitest";
import { ChatEventSchema, readStoredEvents } from "../src";

const call = (name: string) => ({ type: "tool_call", callId: "t1", name, input: { frameId: "f" } });
const result = (name: string, over: object = {}) => ({ type: "tool_result", callId: "t1", name, ok: true, summary: "checked 3 pages", error: null, ...over });

describe("readStoredEvents", () => {
  it("turns an unknown tool's call and result into tool_other and keeps the other events unchanged", () => {
    const known = [{ type: "text", text: "Built it." }, call("build_site"), result("build_site", { summary: "site rev 1" })];
    const out = readStoredEvents([known[0], call("check_site_future"), result("check_site_future"), known[1], known[2]]);
    expect(out).toEqual([
      known[0],
      { type: "tool_other", callId: "t1", name: "check_site_future", phase: "call" },
      { type: "tool_other", callId: "t1", name: "check_site_future", phase: "result", ok: true, summary: "checked 3 pages" },
      known[1],
      known[2],
    ]);
  });

  it("cuts the name to 64 characters and the summary to 200", () => {
    const [e] = readStoredEvents([result("x".repeat(80), { ok: false, summary: "s".repeat(300) })]);
    expect(e).toEqual({ type: "tool_other", callId: "t1", name: "x".repeat(64), phase: "result", ok: false, summary: "s".repeat(200) });
  });

  it("still throws on a malformed known event, a malformed unknown one and an unknown type", () => {
    expect(() => readStoredEvents([{ type: "tool_result", callId: "t1", name: "build_site", ok: "yes" }])).toThrow();
    expect(() => readStoredEvents([{ type: "tool_call", callId: 7, name: "check_site_future" }])).toThrow();
    expect(() => readStoredEvents([{ type: "tool_call", callId: "t1", name: "" }])).toThrow();
    expect(() => readStoredEvents([{ type: "future_event" }])).toThrow();
    expect(() => readStoredEvents({ not: "an array" })).toThrow();
  });

  it("W4: an unknown tool's event must still have a valid envelope (type, callId, ok, summary, error)", () => {
    expect(() => readStoredEvents([result("check_site_future", { ok: "yes" })])).toThrow();
    expect(() => readStoredEvents([result("check_site_future", { summary: 7 })])).toThrow();
    expect(() => readStoredEvents([result("check_site_future", { error: 7 })])).toThrow();
    expect(() => readStoredEvents([{ type: "tool_result", callId: "t1", name: "check_site_future", summary: "x", error: null }])).toThrow();
    expect(() => readStoredEvents([{ type: "tool_result", callId: "t1", name: "check_site_future", ok: true, error: null }])).toThrow();
    expect(() => readStoredEvents([{ type: "tool_call", name: "check_site_future", input: {} }])).toThrow();
    expect(() => readStoredEvents([{ type: "tool_result", callId: "t1", name: "check_site_future", ok: "yes", summary: 7, error: 7 }])).toThrow();
    // input and items of a later release are not this release's to judge: any shape is read.
    expect(readStoredEvents([{ ...call("check_site_future"), input: [1, "two"] }, result("check_site_future", { items: [{ future: true }] })]).map((e) => e.type)).toEqual(["tool_other", "tool_other"]);
  });

  it("the strict schema still refuses an unknown tool name on tool_call and tool_result", () => {
    expect(ChatEventSchema.safeParse(call("check_site_future")).success).toBe(false);
    expect(ChatEventSchema.safeParse(result("check_site_future")).success).toBe(false);
  });
});

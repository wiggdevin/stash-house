// The observer MCP server registers view_live_motion only beside view_live_selection, with a strict input and its own
// instructions; plain and pictures-only servers keep their exact tools and instructions.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import * as mcp from "../src/observer-mcp";

const m = mcp as unknown as Record<string, unknown>;
const MOTION = "view_live_motion";
const ARGS = { tabId: "6f1c2b9e-3d4a-4b5c-8d6e-7f8a9b0c1d2e", revision: "a".repeat(64), cursor: "c1" };

type Rpc = { result?: { tools?: { name: string }[]; instructions?: string; isError?: boolean; content?: { type: string; text?: string; data?: string }[] } };
function call(handlers: Record<string, unknown>, method: string, params: unknown) {
  const req = new Request("http://127.0.0.1/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" } });
  return mcp.observerMcp(req, { jsonrpc: "2.0", id: 1, method, params }, handlers as unknown as mcp.ObserverMcpHandlers).then((r) => r.json() as Promise<Rpc>);
}
function handlers(extra: Record<string, unknown> = {}) {
  return { canvasId: "c", open: async () => ({ doc: new Y.Doc(), release: () => {} }), read: () => { throw new Error("no"); }, ...extra };
}
const initialize = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } };
const pixels = async () => ({ ok: false, refusal: "busy", message: "x" });

describe("view_live_motion on the observer server", () => {
  it("is listed and named in the instructions only with both handlers", async () => {
    const seen: unknown[] = [];
    const motion = async (a: unknown) => { seen.push(a); return { ok: false, refusal: "busy", message: "x" }; };
    const names = async (h: Record<string, unknown>) => (await call(h, "tools/list", {})).result!.tools!.map((t) => t.name).sort();
    expect(await names(handlers())).toEqual(["get_live_canvas"]);
    expect(await names(handlers({ pixels }))).toEqual(["get_live_canvas", "view_live_selection"]);
    expect(await names(handlers({ motion }))).toEqual(["get_live_canvas"]);
    expect(await names(handlers({ pixels, motion }))).toEqual(["get_live_canvas", MOTION, "view_live_selection"]);
    expect((await call(handlers(), "initialize", initialize)).result!.instructions).toBe(mcp.OBSERVER_INSTRUCTIONS);
    expect((await call(handlers({ pixels }), "initialize", initialize)).result!.instructions).toBe(mcp.PIXEL_OBSERVER_INSTRUCTIONS);
    const both = (await call(handlers({ pixels, motion }), "initialize", initialize)).result!.instructions!;
    expect(both).toBe(m.MOTION_OBSERVER_INSTRUCTIONS);
    expect(both).toContain(MOTION);
    expect(both).toContain("view_live_selection");
    expect(m.MOTION_TOOL_NAME).toBe(MOTION);
    expect(m.MOTION_OBSERVER_TOOL_NAMES).toEqual(["get_live_canvas", "view_live_selection", MOTION, "view_live_frame_motion"]);
    expect(seen).toEqual([]);
  });

  it("takes a strict input with an optional half-open window and passes it through", async () => {
    const seen: unknown[] = [];
    const motion = async (a: unknown) => { seen.push(a); return { ok: false, refusal: "busy", message: "x" }; };
    const h = handlers({ pixels, motion });
    for (const args of [ARGS, { ...ARGS, window: { startMs: 0, endMs: 1 } }, { ...ARGS, window: { startMs: 86_399_999, endMs: 86_400_000 } }]) {
      const r = await call(h, "tools/call", { name: MOTION, arguments: args });
      expect(r.result!.isError).toBe(true);
      expect(JSON.parse(r.result!.content![0]!.text!)).toEqual({ refusal: "busy", message: "x" });
    }
    expect(seen).toEqual([ARGS, { ...ARGS, window: { startMs: 0, endMs: 1 } }, { ...ARGS, window: { startMs: 86_399_999, endMs: 86_400_000 } }]);
    for (const bad of [
      { ...ARGS, extra: 1 }, { ...ARGS, window: { startMs: 5, endMs: 5 } }, { ...ARGS, window: { startMs: 6, endMs: 5 } },
      { ...ARGS, window: { startMs: 0, endMs: 86_400_001 } }, { ...ARGS, window: { startMs: 0, endMs: 10, step: 1 } }, { ...ARGS, window: null },
      { ...ARGS, revision: "A".repeat(64) },
    ]) {
      const r = await call(h, "tools/call", { name: MOTION, arguments: bad });
      expect(r.result!.isError, JSON.stringify(bad)).toBe(true);
      expect(r.result!.content![0]!.text).toMatch(/^MCP error -32602: Input validation error/);
    }
    expect(seen).toHaveLength(3);
  });

  it("returns untrusted metadata then one JPEG, and a generic error when the handler throws", async () => {
    const ok = handlers({ pixels, motion: async () => ({ ok: true, meta: { nodeType: "layer" }, image: { mimeType: "image/jpeg", data: "AAAA" } }) });
    const r = await call(ok, "tools/call", { name: MOTION, arguments: ARGS });
    expect(r.result!.content!.map((c) => c.type)).toEqual(["text", "image"]);
    expect(r.result!.content![0]!.text).toMatch(/"nodeType":"layer"/);
    expect(r.result!.content![1]!.data).toBe("AAAA");
    const thrown = await call(handlers({ pixels, motion: async () => { throw new Error("/secret/path"); } }), "tools/call", { name: MOTION, arguments: ARGS });
    expect(thrown.result).toMatchObject({ isError: true, content: [{ type: "text", text: "the selection could not be viewed" }] });
  });
});

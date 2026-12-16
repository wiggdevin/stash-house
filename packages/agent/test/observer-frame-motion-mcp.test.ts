// The observer MCP server registers view_live_frame_motion only beside both other view tools, with view_live_motion's
// strict input; a server without its handler keeps its exact tools.
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import * as mcp from "../src/observer-mcp";
import * as remote from "../src/remote";

const m = mcp as unknown as Record<string, unknown>;
const FRAME_MOTION = "view_live_frame_motion";
const ARGS = { tabId: "6f1c2b9e-3d4a-4b5c-8d6e-7f8a9b0c1d2e", revision: "a".repeat(64), cursor: "c1" };

type Rpc = { result?: { tools?: { name: string; description: string; annotations?: Record<string, unknown> }[]; isError?: boolean; content?: { type: string; text?: string; data?: string }[] } };
function call(handlers: Record<string, unknown>, method: string, params: unknown) {
  const req = new Request("http://127.0.0.1/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" } });
  return mcp.observerMcp(req, { jsonrpc: "2.0", id: 1, method, params }, handlers as unknown as mcp.ObserverMcpHandlers).then((r) => r.json() as Promise<Rpc>);
}
const handlers = (extra: Record<string, unknown> = {}) => ({ canvasId: "c", open: async () => ({ doc: new Y.Doc(), release: () => {} }), read: () => { throw new Error("no"); }, ...extra });
const busy = async () => ({ ok: false, refusal: "busy", message: "x" });

describe("view_live_frame_motion on the observer server", () => {
  it("is listed only with the pixels, motion and frameMotion handlers", async () => {
    const names = async (h: Record<string, unknown>) => (await call(h, "tools/list", {})).result!.tools!.map((t) => t.name).sort();
    expect(await names(handlers({ pixels: busy, motion: busy, frameMotion: busy }))).toEqual(["get_live_canvas", FRAME_MOTION, "view_live_motion", "view_live_selection"]);
    expect(await names(handlers({ pixels: busy, motion: busy }))).toEqual(["get_live_canvas", "view_live_motion", "view_live_selection"]);
    expect(await names(handlers({ pixels: busy, frameMotion: busy }))).toEqual(["get_live_canvas", "view_live_selection"]);
    expect(await names(handlers({ motion: busy, frameMotion: busy }))).toEqual(["get_live_canvas"]);
    expect(await names(handlers({ frameMotion: busy }))).toEqual(["get_live_canvas"]);
    expect(m.FRAME_MOTION_TOOL_NAME).toBe(FRAME_MOTION);
    expect((remote as unknown as Record<string, unknown>).FRAME_MOTION_TOOL_NAME).toBe(FRAME_MOTION);
  });

  it("is read only and its description names every refusal and what the sheet is not", async () => {
    const tools = (await call(handlers({ pixels: busy, motion: busy, frameMotion: busy }), "tools/list", {})).result!.tools!;
    const tool = tools.find((t) => t.name === FRAME_MOTION)!;
    expect(tool).toBeDefined();
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    for (const code of ["no_selection", "not_one_frame", "not_animated", "stale_revision", "stale_selection", "tab_not_live", "not_cleared", "too_large", "busy", "window_empty", "render_failed"]) expect(tool.description).toContain(code);
    expect(tool.description).toMatch(/end exclusive/);
    expect(tool.description).toMatch(/untrusted data/);
  });

  it("is named in the motion instructions, with the tab's cursor and the re-read rule; not for fewer grants", async () => {
    const init = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } };
    const said = async (h: Record<string, unknown>) => ((await call(h, "initialize", init)).result as unknown as { instructions: string }).instructions;
    const all = await said(handlers({ pixels: busy, motion: busy, frameMotion: busy }));
    expect(all).toBe(mcp.MOTION_OBSERVER_INSTRUCTIONS);
    expect(all).toMatch(/view_live_frame_motion returns [^.]*frame[^.]*\./);
    expect(all).toMatch(/re-read get_live_canvas after any change before calling any of the three/i);
    expect(await said(handlers({ pixels: busy }))).not.toContain(FRAME_MOTION);
    expect(await said(handlers())).not.toContain(FRAME_MOTION);
    const tools = (await call(handlers({ pixels: busy, motion: busy, frameMotion: busy }), "tools/list", {})).result!.tools!;
    expect(tools.find((t) => t.name === FRAME_MOTION)!.description).toContain("cursor (that tab's cursor)");
  });

  it("takes a strict input with an optional half-open window and passes it through", async () => {
    const seen: unknown[] = [];
    const h = handlers({ pixels: busy, motion: busy, frameMotion: async (a: unknown) => { seen.push(a); return busy(); } });
    const good = [ARGS, { ...ARGS, window: { startMs: 0, endMs: 1 } }];
    for (const args of good) {
      const r = await call(h, "tools/call", { name: FRAME_MOTION, arguments: args });
      expect(JSON.parse(r.result!.content![0]!.text!)).toEqual({ refusal: "busy", message: "x" });
    }
    for (const bad of [{ ...ARGS, frameId: "f" }, { ...ARGS, window: { startMs: 5, endMs: 5 } }, { ...ARGS, window: { startMs: 0, endMs: 10, step: 1 } }, { ...ARGS, window: null }, { ...ARGS, cursor: "" }]) {
      const r = await call(h, "tools/call", { name: FRAME_MOTION, arguments: bad });
      expect(r.result!.isError, JSON.stringify(bad)).toBe(true);
      expect(r.result!.content![0]!.text).toMatch(/^MCP error -32602: Input validation error/);
    }
    expect(seen).toEqual(good);
  });

  it("returns untrusted metadata then one JPEG, and a generic error when the handler throws", async () => {
    const ok = handlers({ pixels: busy, motion: busy, frameMotion: async () => ({ ok: true, meta: { evidenceOf: "rendered_frame" }, image: { mimeType: "image/jpeg", data: "AAAA" } }) });
    const r = await call(ok, "tools/call", { name: FRAME_MOTION, arguments: ARGS });
    expect(r.result!.content!.map((c) => c.type)).toEqual(["text", "image"]);
    expect(r.result!.content![0]!.text).toMatch(/"evidenceOf":"rendered_frame"/);
    const thrown = await call(handlers({ pixels: busy, motion: busy, frameMotion: async () => { throw new Error("/secret/path"); } }), "tools/call", { name: FRAME_MOTION, arguments: ARGS });
    expect(thrown.result).toMatchObject({ isError: true, content: [{ type: "text", text: "the selection could not be viewed" }] });
  });
});

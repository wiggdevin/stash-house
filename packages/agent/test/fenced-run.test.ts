/**
 * M17 fenced runs, MCP side: with STASH_AGENT_FENCE_FRAME the server lists only reads plus set_text and set_style, and
 * those two change only unlocked direct layers of the fenced frame (checked synchronously on every id at the write),
 * even where the ordinary edit rule would allow more: the selected frame itself, a node this agent made elsewhere.
 */
import { addText, createCanvasDoc, createFrame, setLocked } from "@stash/doc";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AGENT_ACTIVE_TOOL_NAMES, FENCED_RUN_TOOLS } from "@stash/schema";
import { describe, expect, it } from "vitest";
import type * as Y from "yjs";
import { readConfig } from "../src/config";
import { assertFencedTool } from "../src/fence";
import { buildServer, registeredTools } from "../src/mcp-main";
import type { ToolContext } from "../src/tools";

const U = "local-user" as const;
const ME = "agent:chat" as const;
const base = {
  STASH_API: "http://127.0.0.1:5340/api",
  STASH_SYNC: "ws://127.0.0.1:5341",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_RUN: "r_" + "c".repeat(32),
  STASH_AGENT_TOOLS: AGENT_ACTIVE_TOOL_NAMES.join(","),
};

function canvas() {
  const doc = createCanvasDoc();
  const F = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "F", x: 0, y: 0 }, U);
  const f1 = addText(doc, { frameId: F, width: 200, height: 40, text: "one" }, U);
  const f2 = addText(doc, { frameId: F, y: 100, width: 200, height: 40, text: "two" }, U);
  setLocked(doc, [f2], true, U);
  const G = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "G", x: 4000, y: 0 }, U);
  const g1 = addText(doc, { frameId: G, width: 200, height: 40, text: "other" }, U);
  // Made by this agent on an earlier turn, outside the fenced frame: the ordinary rule lets it edit this.
  const own = addText(doc, { frameId: G, y: 100, width: 200, height: 40, text: "mine" }, ME);
  return { doc, F, f1, f2, G, g1, own };
}

function ctxFor(doc: Y.Doc, F: string, fence: string | null = F): ToolContext {
  const config = readConfig({
    ...base,
    STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [F], itemIds: [] }),
    STASH_AGENT_FRAME_GRANTS: JSON.stringify([F]),
    ...(fence ? { STASH_AGENT_FENCE_FRAME: fence } : {}),
  });
  return {
    config,
    canvas: doc,
    budget: { generations: 0, removals: 0 },
    async api() {
      return new Response(JSON.stringify({ error: "not reachable in this test" }), { status: 500 });
    },
  };
}

async function withClient<T>(ctx: ToolContext, fn: (c: Client) => Promise<T>): Promise<T> {
  const server = buildServer(ctx);
  const client = new Client({ name: "fixture", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

const snap = (doc: Y.Doc) => JSON.stringify(doc.getMap("artboards").toJSON());
const text = (r: unknown) => JSON.stringify((r as { content?: unknown }).content);

describe("STASH_AGENT_FENCE_FRAME", () => {
  it("is read when set, absent otherwise, and an empty value fails closed", () => {
    const ctx = { ...base, STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [], itemIds: [] }) };
    expect(readConfig({ ...ctx, STASH_AGENT_FENCE_FRAME: "frame-1" }).fenceFrameId).toBe("frame-1");
    expect(readConfig(ctx).fenceFrameId).toBeUndefined();
    expect(() => readConfig({ ...ctx, STASH_AGENT_FENCE_FRAME: "" })).toThrow(/FENCE_FRAME/);
  });

  it("lists only the fenced tools, whatever STASH_AGENT_TOOLS says; refuses any other tool at dispatch", async () => {
    const c = canvas();
    const ctx = ctxFor(c.doc, c.F);
    expect(registeredTools(ctx.config).sort()).toEqual([...FENCED_RUN_TOOLS].sort());
    expect(registeredTools(ctxFor(c.doc, c.F, null).config)).toContain("place_item");
    expect(() => assertFencedTool(ctx, "remove_nodes")).toThrow(/fenced to frame/);
    expect(() => assertFencedTool(ctx, "set_text")).not.toThrow();
    const before = snap(c.doc);
    await withClient(ctx, async (client) => {
      const listed = (await client.listTools()).tools.map((t) => t.name).sort();
      expect(listed).toEqual([...FENCED_RUN_TOOLS].sort());
      for (const [name, args] of [["remove_nodes", { nodeIds: [c.own] }], ["add_text", { frameId: c.F, text: "x" }], ["move_nodes", { nodeIds: [c.f1], dx: 5, dy: 0 }]] as const) {
        const r = await client.callTool({ name, arguments: args }).catch((e: Error) => ({ isError: true, content: [{ type: "text", text: e.message }] }));
        expect(r.isError).toBe(true);
      }
    });
    expect(snap(c.doc)).toBe(before);
  });

  it("set_text and set_style change a layer of the frame, and nothing outside it, the frame itself or a locked layer", async () => {
    const c = canvas();
    const ctx = ctxFor(c.doc, c.F);
    await withClient(ctx, async (client) => {
      const before = snap(c.doc);
      for (const [name, args, why] of [
        ["set_text", { nodeId: c.g1, text: "x" }, /outside frame/],
        ["set_text", { nodeId: c.own, text: "x" }, /outside frame/],
        ["set_style", { nodeIds: [c.own], style: { color: "#ff0000" } }, /outside frame/],
        ["set_style", { nodeIds: [c.F], style: { background: "#112233" } }, /outside frame/],
        ["set_style", { nodeIds: [c.f1, c.g1], style: { color: "#ff0000" } }, /outside frame/],
        ["set_text", { nodeId: c.f2, text: "x" }, /is locked/],
        ["set_text", { nodeId: "gone", text: "x" }, /not found/],
      ] as const) {
        const r = await client.callTool({ name, arguments: args });
        expect(r.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
        expect(text(r)).toMatch(why);
      }
      expect(snap(c.doc)).toBe(before);
      expect((await client.callTool({ name: "set_text", arguments: { nodeId: c.f1, text: "new words" } })).isError).toBeFalsy();
      expect((await client.callTool({ name: "set_style", arguments: { nodeIds: [c.f1], style: { color: "#00ff00" } } })).isError).toBeFalsy();
    });
    const f1 = (c.doc.getMap("artboards").get(c.f1) as Y.Map<unknown>).toJSON();
    expect(f1).toMatchObject({ text: "new words", color: "#00ff00" });
  });

  it("a frame that is locked after admission blocks every write", async () => {
    const c = canvas();
    const ctx = ctxFor(c.doc, c.F);
    setLocked(c.doc, [c.F], true, U);
    await withClient(ctx, async (client) => {
      const r = await client.callTool({ name: "set_text", arguments: { nodeId: c.f1, text: "x" } });
      expect(r.isError).toBe(true);
      expect(text(r)).toMatch(/locked or no longer an ad or motion frame/);
    });
  });

  it("without a fence, the ordinary rule still lets the agent edit its own node elsewhere (unchanged)", async () => {
    const c = canvas();
    await withClient(ctxFor(c.doc, c.F, null), async (client) => {
      expect((await client.callTool({ name: "set_text", arguments: { nodeId: c.own, text: "still mine" } })).isError).toBeFalsy();
    });
  });
});

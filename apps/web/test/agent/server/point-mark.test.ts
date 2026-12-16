// @vitest-environment node
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { addShape, createCanvasDoc, createFrame, LOCAL } from "@stash/doc";
import { FAKE, ndjson, post, tempStore } from "./helpers";
import { fixtureScope } from "../../fixture-store";

const dir = tempStore("point");
process.env.STASH_CLAUDE_BIN = FAKE("ok");
const scope = fixtureScope("point");
const doc = createCanvasDoc();
const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: -35, y: 14 }, LOCAL);
const layerId = addShape(doc, { frameId, shape: "ellipse", x: 620, y: 296, width: 44, height: 44 }, LOCAL);
const mark = { frameId, width: 1080, height: 1080, x: 642, y: 318, layerId };
const box = { kind: "box", frameId, width: 1080, height: 1080, x: 600, y: 300, w: 85, h: 36, layerIds: [layerId] };
const peer = await import("@/agent-server/canvas-peer");
vi.spyOn(peer, "withCanvasPeer").mockImplementation(async (_, read) => read(doc));
const chat = await import("@/app/api/agent/chat/route");
const { agentStore, settleJobs } = await import("@/agent-server/state");

afterAll(async () => {
  await settleJobs();
  doc.destroy();
  rmSync(dir, { recursive: true, force: true });
});

function send(point: typeof mark | typeof box, selectedNodeIds = [point.frameId]) {
  return chat.POST(post("/api/agent/chat", {
    scope: { type: "canvas", canvasId: "point" }, context: { surface: "canvas", selectedNodeIds }, message: "Place an X here", mark: point,
  }));
}

it.each([
  { frameId: "elsewhere" }, { x: 1080 }, { y: 1080 }, { height: 1000 }, { layerId: "gone" },
])("rejects a stale or out-of-frame point %o before storing a turn", async patch => {
  const res = await send({ ...mark, ...patch });
  expect(res.status).toBe(400);
  expect((await res.json()).message).toMatch(/point|frame/i);
});

it("never selects a frame through a mark", async () => {
  const res = await send(mark, []);
  expect(res.status).toBe(400);
  expect((await res.json()).message).toMatch(/point|frame/i);
});

it.each([
  { frameId: "elsewhere" }, { x: 1000 }, { y: 1050 }, { w: 0 }, { h: 0 }, { height: 1024 }, { layerIds: [] },
])("refuses invalid box %o before the turn", async patch => {
  const res = await send({ ...box, ...patch });
  expect(res.status).toBe(400);
  expect((await res.json()).message).toMatch(/box|frame/i);
});

it.each([mark, box])("delivers the mark and centre as an untrusted hint only %o", async hint => {
  const res = await send(hint);
  expect(res.status).toBe(200);
  await ndjson(res).rest();
  const { stdin, argv } = JSON.parse(readFileSync(join(dir, "agent-work", "runs.jsonl"), "utf8").trim().split("\n").at(-1)!);
  const block = JSON.parse(stdin.split("<untrusted_context>")[1].split("</untrusted_context>")[0]);
  expect(block.mark).toMatchObject(hint);
  expect(block.mark.coordinates).toContain(`frame-local pixels from the top-left of frame ${frameId}, size 1080 x 1080`);
  expect(block.mark.placement).toContain("kind" in hint ? "centre (642.5, 318)" : "x - w/2, y - h/2");
  expect(block.mark.scope).toMatch(/hint.*no selection or write permission/i);
  expect(block.context).not.toHaveProperty("mark");
  const env = JSON.parse(argv[argv.indexOf("--mcp-config") + 1]).mcpServers.stash.env;
  expect(JSON.parse(env.STASH_AGENT_CONTEXT)).toEqual(block.context);
  expect(JSON.parse(env.STASH_AGENT_FRAME_GRANTS)).toEqual([frameId]);
  const messages = agentStore(scope).listMessages(res.headers.get("x-stash-conversation-id")!);
  expect(messages[0]?.context).toEqual(block.context);
  expect(JSON.stringify(messages)).not.toContain('"mark"');
});

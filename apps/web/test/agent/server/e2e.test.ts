import { fixtureScope } from "../../fixture-store";
// @vitest-environment node
/**
 * End to end without a model: POST /api/agent/chat spawns a fake claude (fake-claude/mcp.mjs) that starts the real
 * stash MCP server from --mcp-config. The MCP server joins a real sync server as a Node peer (no Origin header) and
 * calls the web API over loopback HTTP, which here is a small node:http bridge to the route handlers.
 */
import { createServer, type Server } from "node:http";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChatEvent } from "@stash/schema";
import { FAKE, ndjson, tempStore } from "./helpers";

const dir = tempStore("e2e");
const { listItemNodes, root } = await import("@stash/doc");
const { startSyncServer, withDoc } = await import("../../../../sync/src/server");
const chat = await import("@/app/api/agent/chat/route");
const generate = await import("@/app/api/generate/route");
const estimate = await import("@/app/api/generate/estimate/route");
const jobRoute = await import("@/app/api/generate/[jobId]/route");
const { settleJobs } = await import("@/agent-server/state");

let sync: Awaited<ReturnType<typeof startSyncServer>>;
let http: Server;
let origin = "";

async function route(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname;
  if (path === "/api/generate") return generate.POST(req);
  if (path === "/api/generate/estimate") return estimate.POST(req);
  const m = /^\/api\/generate\/([^/]+)$/.exec(path);
  if (m) return jobRoute.GET(req, { params: Promise.resolve({ jobId: m[1]! }) });
  return Response.json({ error: "not found" }, { status: 404 });
}

beforeAll(async () => {
  sync = await startSyncServer({ scope: fixtureScope(), port: 0, dbPath: join(dir, "canvas.db") });
  process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`;
  http = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const r = await route(new Request(`${origin}${req.url}`, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined }));
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
});

afterAll(async () => {
  await settleJobs();
  await new Promise((r) => http.close(r));
  await sync.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe("chat -> MCP server -> sync and generate", () => {
  it("writes to the canvas as agent:chat and completes a generated image in place", { timeout: 30_000 }, async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("mcp");
    const res = await chat.POST(
      new Request(`${origin}/api/agent/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope: { type: "canvas", canvasId: "e2e" }, message: "make a lamp", context: { surface: "canvas" }, allowGeneration: true }),
      }),
    );
    const events = await ndjson(res).rest();
    const types = events.map((e) => e.type);
    expect(types[0]).toBe("start");
    expect(types[1]).toBe("tools");
    expect((events[1] as { tools: string[] }).tools).toContain("mcp__stash__place_item");
    expect(events.at(-1)).toMatchObject({ type: "done", answer: "Made a section and a lamp." });
    const results = events.filter((e): e is Extract<ChatEvent, { type: "tool_result" }> => e.type === "tool_result");
    expect(results.map((r) => [r.name, r.ok])).toEqual([["create_section", true], ["generate_image", true], ["get_canvas", true]]);
    // The estimate the jobs routes pushed belongs to the generate_image call, once (estimate, then start, same numbers).
    expect(events.filter((e) => e.type === "estimate")).toEqual([expect.objectContaining({ callId: "toolu_2", estimate: expect.objectContaining({ provider: "mock", credits: 1 }) })]);
    const gens = events.filter((e): e is Extract<ChatEvent, { type: "generation" }> => e.type === "generation");
    // Each conversation is its own agent (audit 2026-12-08), so one chat cannot remove another chat's nodes.
    const me = `agent:chat.${(events[0] as { conversationId: string }).conversationId}`;
    expect(gens[0]!.job).toMatchObject({ requestedBy: me, status: "initiated" });

    await settleJobs();
    const { nodes, sections } = await withDoc(sync.hocuspocus, "project:e2e", (doc) => ({
      nodes: listItemNodes(doc),
      sections: [...root(doc, "sections").values()].map((s: { toJSON(): Record<string, unknown> }) => s.toJSON()),
    }));
    expect(sections).toEqual([expect.objectContaining({ name: "Ideas", createdBy: me })]);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({ createdBy: me, left: 600, top: 0, itemId: gens[0]!.job.itemId });
    expect(nodes[0]!.genStatus ?? null).toBeNull();
    expect(nodes[0]!.cache?.cover).toMatch(/^\/media\/store\//);
  });
});

// @vitest-environment node
/**
 * fix/agent-sight-core: a tray-only selection reaches the agent through the runner. POST /api/agent/chat with a
 * fake `claude` (nothing reaches a model), a canvas scope and a context holding only tray picks; the MCP server's STASH_AGENT_CONTEXT
 * from that run goes unchanged into the agent's readConfig and handlers (stubbed API). get_selection lists the picks
 * and view_items with no items views them. Synthetic ids; spends nothing.
 */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FAKE, ndjson, post, tempStore } from "./helpers";

const dir = tempStore("selection-tray");
// 1E: a chat to a canvas is refused unless the canvas is registered (open mode too).
(await import("../../fixture-store")).fixtureScope("tray");
const chat = await import("@/app/api/agent/chat/route");
const { settleJobs } = await import("@/agent-server/state");
const { TOOL_HANDLERS: H, UNTRUSTED_PREFIX } = await import("@stash/agent/tools");
const { readConfig } = await import("@stash/agent/config");

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");

afterAll(async () => {
  await settleJobs();
  rmSync(dir, { recursive: true, force: true });
});

describe("tray picks through the runner", () => {
  it("a context with only tray picks: get_selection lists them and a default view_items views them", async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("ok");
    const picks = [
      { itemId: "u_tray_syn1", role: "background" },
      { itemId: "u_tray_syn2", role: "component" },
    ];
    const res = await chat.POST(post("/api/agent/chat", { scope: { type: "canvas", canvasId: "tray" }, message: "use my tray", context: { surface: "canvas", selectedNodeIds: [], itemIds: [], picks } }));
    expect(res.status).toBe(200);
    await ndjson(res).rest();
    const runs = readFileSync(join(dir, "agent-work", "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[] });
    const argv = runs.at(-1)!.argv;
    const env = JSON.parse(argv[argv.indexOf("--mcp-config") + 1]!).mcpServers.stash.env as Record<string, string>;
    // The runner's own tool list, unchanged: it gives this run both tools.
    expect(env.STASH_AGENT_TOOLS!.split(",")).toEqual(expect.arrayContaining(["view_items", "get_selection"]));

    const viewedIds: string[][] = [];
    const ctx = {
      config: readConfig(env),
      canvas: null,
      budget: { generations: 0, removals: 0, views: 0 },
      jobs: new Set<string>(),
      async api(path: string, init?: RequestInit) {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        const item = /^\/items\/([^/?]+)$/.exec(path);
        let out: unknown = { error: "not found" };
        if (item) out = { item: { id: decodeURIComponent(item[1]!), kind: "image", title: "Synthetic tray item", tags: [], colors: [] } };
        else if (path === "/agent/view") {
          viewedIds.push(body.items.map((i: { itemId: string }) => i.itemId));
          out = { images: body.items.map((i: { itemId: string }) => ({ itemId: i.itemId, part: null, title: "Synthetic", width: 10, height: 10, mimeType: "image/jpeg", data: JPEG })), skipped: [] };
        }
        return new Response(JSON.stringify(out), { status: item || path === "/agent/view" ? 200 : 404, headers: { "content-type": "application/json" } });
      },
    };
    const sel = JSON.parse(String(await H.get_selection(ctx as never, {} as never)).slice(UNTRUSTED_PREFIX.length + 1));
    expect(sel.items.map((i: { id: string }) => i.id)).toEqual(["u_tray_syn1", "u_tray_syn2"]);
    expect(sel.total).toBe(2);
    await H.view_items(ctx as never, {} as never);
    expect(viewedIds).toEqual([["u_tray_syn1", "u_tray_syn2"]]);
  });
});

// @vitest-environment node
import { rmSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { ChatEvent, ChatRequest } from "@stash/schema";
import { BASE, FAKE, ndjson, post, readRuns, tempStore } from "./helpers";

const dir = tempStore("trays-history");
const { fixtureScope } = await import("../../fixture-store");
const scope = fixtureScope("hc", "elsewhere", "tray");
const historyRoute = await import("@/app/api/agent/history/route");
const chat = await import("@/app/api/agent/chat/route");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");
const { ChatRefused, runChat } = await import("@/agent-server/runner");
const { TOOL_HANDLERS: H, UNTRUSTED_PREFIX } = await import("@stash/agent/tools");
const { readConfig } = await import("@stash/agent/config");
type LiveRun = import("@/agent-server/state").LiveRun;

const RUN = "r_" + "9".repeat(32);
afterEach(() => agentGlobals().runs.delete(RUN));
afterAll(async () => {
  await settleJobs();
  rmSync(dir, { recursive: true, force: true });
});

describe("get_canvas_history route", () => {
  const agents = agentStore(scope);
  const current = agents.createConversation("canvas:hc", "Current");
  const older = agents.createConversation("canvas:hc", "Bottles");
  agents.appendMessage({ conversationId: older.id, role: "user", text: "find bottles " + "x".repeat(300) });
  agents.appendMessage({ conversationId: older.id, role: "assistant", text: "ASSISTANT TEXT NEVER RETURNED" });
  const second = agents.createConversation("canvas:hc", "Blood");
  agents.appendMessage({ conversationId: second.id, role: "user", text: "pull blood refs" });
  const away = agents.createConversation("canvas:elsewhere", "Away");
  agents.appendMessage({ conversationId: away.id, role: "user", text: "other canvas request" });
  let strangerId: string | null = null;
  try {
    const st = agentStore({ ...scope, userId: "someone-else" });
    const c = st.createConversation("canvas:hc", "Stranger");
    st.appendMessage({ conversationId: c.id, role: "user", text: "stranger request" });
    strangerId = c.id;
  } catch { /* unknown user refused */ }

  const addRun = (over: Partial<{ scope: string; tools: string[] }> = {}) =>
    agentGlobals().runs.set(RUN, { runId: RUN, scope: over.scope ?? "canvas:hc", storeScope: scope, conversationId: current.id, tools: new Set(over.tools ?? ["get_canvas_history"]), canvasSnap: null } as unknown as LiveRun);
  const get = (q = "", headers: Record<string, string> = { "x-stash-agent-run": RUN }) => historyRoute.GET(new Request(`${BASE}/api/agent/history${q}`, { headers }));

  it("returns caller's other canvas chats clipped, filters threadId, and refuses invalid params or missing run/tool/canvas", async () => {
    addRun();
    const res = await get();
    expect(res.status).toBe(200);
    const body = await res.json();
    const ids = body.threads.map((t: { thread: string }) => t.thread);
    expect(ids.sort()).toEqual([older.id, second.id].sort());
    expect(ids).not.toContain(current.id);
    expect(ids).not.toContain(away.id);
    if (strangerId) expect(ids).not.toContain(strangerId);
    expect(JSON.stringify(body)).not.toMatch(/ASSISTANT TEXT|other canvas request|stranger request/);
    const req0 = body.threads.find((t: { thread: string }) => t.thread === older.id).requests[0] as string;
    expect(req0.length).toBe(200);
    expect(req0.endsWith("…")).toBe(true);

    const one = await (await get(`?threadId=${second.id}`)).json();
    expect(one.threads.map((t: { thread: string }) => t.thread)).toEqual([second.id]);
    expect(one.threads[0].requests).toEqual(["pull blood refs"]);
    expect((await (await get(`?threadId=${away.id}`)).json()).threads).toEqual([]);
    expect((await get("?threadId=nope")).status).toBe(400);
    expect((await get("?canvasId=elsewhere")).status).toBe(400);

    agentGlobals().runs.delete(RUN);
    expect((await get("", {})).status).toBe(403);
    expect((await get()).status).toBe(403);
    addRun({ tools: ["get_canvas"] });
    expect((await get()).status).toBe(403);
    addRun({ scope: "library" });
    expect((await get()).status).toBe(403);
  });
});

describe("tray picks through the runner & arrival tray panel turn", () => {
  it("tray-only picks reach get_selection and default view_items via STASH_AGENT_CONTEXT", async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("ok");
    const picks = [{ itemId: "u_tray_syn1", role: "background" }, { itemId: "u_tray_syn2", role: "component" }];
    const res = await chat.POST(post("/api/agent/chat", { scope: { type: "canvas", canvasId: "tray" }, message: "use my tray", context: { surface: "canvas", selectedNodeIds: [], itemIds: [], picks } }));
    expect(res.status).toBe(200);
    await ndjson(res).rest();
    const argv = readRuns(dir).at(-1)!.argv;
    const env = JSON.parse(argv[argv.indexOf("--mcp-config") + 1]!).mcpServers.stash.env as Record<string, string>;
    expect(env.STASH_AGENT_TOOLS!.split(",")).toEqual(expect.arrayContaining(["view_items", "get_selection"]));

    const viewed: string[][] = [];
    const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
    const ctx = {
      config: readConfig(env), canvas: null, budget: { generations: 0, removals: 0, views: 0 }, jobs: new Set<string>(),
      async api(path: string, init?: RequestInit) {
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        const item = /^\/items\/([^/?]+)$/.exec(path);
        const out = item ? { item: { id: decodeURIComponent(item[1]!), kind: "image", title: "Synthetic", tags: [], colors: [] } }
          : path === "/agent/view" ? (viewed.push(body.items.map((i: { itemId: string }) => i.itemId)), { images: body.items.map((i: { itemId: string }) => ({ itemId: i.itemId, part: null, title: "Synthetic", width: 10, height: 10, mimeType: "image/jpeg", data: JPEG })), skipped: [] })
          : { error: "not found" };
        return new Response(JSON.stringify(out), { status: item || path === "/agent/view" ? 200 : 404, headers: { "content-type": "application/json" } });
      },
    };
    const sel = JSON.parse(String(await H.get_selection(ctx as never, {} as never)).slice(UNTRUSTED_PREFIX.length + 1));
    expect(sel.items.map((i: { id: string }) => i.id)).toEqual(["u_tray_syn1", "u_tray_syn2"]);
    expect(sel.total).toBe(2);
    await H.view_items(ctx as never, {} as never);
    expect(viewed).toEqual([["u_tray_syn1", "u_tray_syn2"]]);
  });

  it("arrival tray turn emits panel without a model, stores and reuses conversation, and refuses other prompts or unknown conv", async () => {
    const saved = [process.env.STASH_CLAUDE_BIN, process.env.STASH_CODEX_BIN, process.env.STASH_AGY_BIN];
    process.env.STASH_CLAUDE_BIN = "/nonexistent/claude";
    process.env.STASH_CODEX_BIN = "/nonexistent/codex";
    process.env.STASH_AGY_BIN = "/nonexistent/agy";
    const req = (message: string, conversationId?: string): ChatRequest => ({
      scope: { type: "library" }, message, context: { surface: "library", selectedNodeIds: [], itemIds: [] },
      ...(conversationId ? { conversationId } : {}),
    });
    const opts = () => ({ apiBase: "http://127.0.0.1:5458", signal: new AbortController().signal });
    const all = async (it: AsyncIterable<ChatEvent>) => { const out: ChatEvent[] = []; for await (const e of it) out.push(e); return out; };
    try {
      const evs = await all(runChat(scope, req("Sort recent saves"), opts()));
      expect(evs.map((e) => e.type)).toEqual(["start", "panel", "done"]);
      expect(evs[1]).toEqual({ type: "panel", libraryId: "tray", version: 1, source: "root = ArrivalTray()" });

      const first = await all(runChat(scope, req("sort my recent saves"), opts()));
      const id = (first[0] as Extract<ChatEvent, { type: "start" }>).conversationId;
      await all(runChat(scope, req("Show recent saves", id), opts()));
      const msgs = agentStore(scope).listMessages(id);
      expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
      expect(msgs[1]!.events).toEqual([{ type: "panel", libraryId: "tray", version: 1, source: "root = ArrivalTray()" }]);

      expect(() => runChat(scope, req("Sort recent saves into a board called Ideas"), opts())).toThrow(ChatRefused);
      try { runChat(scope, req("Sort recent saves", "c_nope"), opts()); expect.unreachable(); }
      catch (e) { expect((e as InstanceType<typeof ChatRefused>).status).toBe(404); }
    } finally {
      [process.env.STASH_CLAUDE_BIN, process.env.STASH_CODEX_BIN, process.env.STASH_AGY_BIN] = saved;
    }
  });
});

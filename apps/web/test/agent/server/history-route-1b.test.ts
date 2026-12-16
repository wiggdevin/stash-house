// @vitest-environment node
/**
 * Spec 1B: GET /api/agent/history (get_canvas_history) in open mode. Only a live canvas run with the tool may read it;
 * it returns the caller's own other chats on the run's canvas, never this chat, another user's chats or another
 * canvas's chats; requests are clipped to 200 characters; threadId keeps one chat; other parameters are refused.
 */
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { BASE, tempStore } from "./helpers";

const dir = tempStore("history-route-1b");
const route = await import("@/app/api/agent/history/route");
const { agentGlobals, agentStore } = await import("@/agent-server/state");
const { fixtureScope } = await import("../../fixture-store");
type LiveRun = import("@/agent-server/state").LiveRun;

const scope = fixtureScope("hc", "elsewhere");
const RUN = "r_" + "9".repeat(32);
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
  const stranger = agentStore({ ...scope, userId: "someone-else" });
  const c = stranger.createConversation("canvas:hc", "Stranger");
  stranger.appendMessage({ conversationId: c.id, role: "user", text: "stranger request" });
  strangerId = c.id;
} catch {
  // The store may refuse an unknown user outright; then there is nothing of theirs to leak.
}

function addRun(over: Partial<{ scope: string; tools: string[] }> = {}) {
  agentGlobals().runs.set(RUN, {
    runId: RUN, scope: over.scope ?? "canvas:hc", storeScope: scope, conversationId: current.id,
    tools: new Set(over.tools ?? ["get_canvas_history"]), canvasSnap: null,
  } as unknown as LiveRun);
}
const get = (q = "", headers: Record<string, string> = { "x-stash-agent-run": RUN }) => route.GET(new Request(`${BASE}/api/agent/history${q}`, { headers }));

afterEach(() => agentGlobals().runs.delete(RUN));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("Spec 1B: get_canvas_history route", () => {
  it("returns only the caller's other chats on this canvas, requests clipped, no assistant text", async () => {
    addRun();
    const res = await get();
    expect(res.status).toBe(200);
    const body = await res.json();
    const ids = body.threads.map((t: { thread: string }) => t.thread);
    expect(ids.sort()).toEqual([older.id, second.id].sort());
    expect(ids).not.toContain(current.id);
    expect(ids).not.toContain(away.id);
    if (strangerId) expect(ids).not.toContain(strangerId);
    const text = JSON.stringify(body);
    expect(text).not.toContain("ASSISTANT TEXT");
    expect(text).not.toContain("other canvas request");
    expect(text).not.toContain("stranger request");
    const req = body.threads.find((t: { thread: string }) => t.thread === older.id).requests[0] as string;
    expect(req.length).toBe(200);
    expect(req.endsWith("…")).toBe(true);
  });

  it("threadId keeps one chat; a bad id or another parameter is refused", async () => {
    addRun();
    const one = await (await get(`?threadId=${second.id}`)).json();
    expect(one.threads.map((t: { thread: string }) => t.thread)).toEqual([second.id]);
    expect(one.threads[0].requests).toEqual(["pull blood refs"]);
    expect((await (await get(`?threadId=${away.id}`)).json()).threads).toEqual([]);
    expect((await get("?threadId=nope")).status).toBe(400);
    expect((await get("?canvasId=elsewhere")).status).toBe(400);
  });

  it("403 without a live run, without the tool, or outside a canvas chat", async () => {
    expect((await get("", {})).status).toBe(403);
    expect((await get()).status).toBe(403); // header names a run that is not live
    addRun({ tools: ["get_canvas"] });
    expect((await get()).status).toBe(403);
    addRun({ scope: "library" });
    expect((await get()).status).toBe(403);
  });
});

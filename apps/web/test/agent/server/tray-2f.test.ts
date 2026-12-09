// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/** Slice 2F: "Sort recent saves" answers with the arrival tray panel, stored with the turn, and starts no model. */
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import type { ChatEvent, ChatRequest } from "@stash/schema";
import { tempStore } from "./helpers";

const dir = tempStore("tray");
process.env.STASH_GEN_PROVIDER = "mock";
// No model CLI exists: an ordinary message is refused (503), the tray turn still answers.
process.env.STASH_CLAUDE_BIN = "/nonexistent/claude";
process.env.STASH_CODEX_BIN = "/nonexistent/codex";
process.env.STASH_AGY_BIN = "/nonexistent/agy";
const { runChat, ChatRefused } = await import("@/agent-server/runner");
const { agentStore } = await import("@/agent-server/state");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const req = (message: string, conversationId?: string): ChatRequest => ({
  scope: { type: "library" },
  message,
  context: { surface: "library", selectedNodeIds: [], itemIds: [] },
  ...(conversationId ? { conversationId } : {}),
});
const opts = () => ({ apiBase: "http://127.0.0.1:5458", signal: new AbortController().signal });
async function all(it: AsyncIterable<ChatEvent>) {
  const out: ChatEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

describe("the arrival tray turn", () => {
  it("emits start, one tray panel and done, with no model available", async () => {
    const events = await all(runChat(fixtureScope(), req("Sort recent saves"), opts()));
    expect(events.map((e) => e.type)).toEqual(["start", "panel", "done"]);
    expect(events[1]).toEqual({ type: "panel", libraryId: "tray", version: 1, source: "root = ArrivalTray()" });
  });
  it("stores the user message and a panel reply, so the thread replays it; the next turn reuses the conversation", async () => {
    const first = await all(runChat(fixtureScope(), req("sort my recent saves"), opts()));
    const id = (first[0] as Extract<ChatEvent, { type: "start" }>).conversationId;
    await all(runChat(fixtureScope(), req("Show recent saves", id), opts()));
    const msgs = agentStore(fixtureScope()).listMessages(id);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(msgs[1]!.events).toEqual([{ type: "panel", libraryId: "tray", version: 1, source: "root = ArrivalTray()" }]);
  });
  it("twin: any other message still needs a model (503 here)", () => {
    expect(() => runChat(fixtureScope(), req("Sort recent saves into a board called Ideas"), opts())).toThrow(ChatRefused);
  });
  it("an unknown conversation → refused 404", () => {
    try {
      runChat(fixtureScope(), req("Sort recent saves", "c_nope"), opts());
      expect.unreachable();
    } catch (e) {
      expect((e as InstanceType<typeof ChatRefused>).status).toBe(404);
    }
  });
});

import { fixtureStore } from "./fixture-store";
/** S4a-1 decision 7, done check 6: listMessages reads a later release's tool events; appendMessage stays strict. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentStore } from "../src/agent-store";

let dir: string;
let store: ReturnType<typeof fixtureStore>;
let agent: AgentStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "stash-agent-stored-events-"));
  store = fixtureStore(join(dir, "stash.db"));
  agent = new AgentStore(store);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A message whose events column is then set with raw SQL, as a later release would have stored it. */
function rawRow(events: unknown[]): string {
  const c = agent.createConversation("canvas:p1", "t");
  const m = agent.appendMessage({ conversationId: c.id, role: "assistant", text: "done" });
  store.db.prepare("UPDATE agent_messages SET events = ? WHERE id = ?").run(JSON.stringify(events), m.id);
  return c.id;
}

describe("stored events from a later release", () => {
  it("listMessages returns two tool_other events for check_site_future and the other events unchanged", () => {
    const text = { type: "text", text: "Checked." };
    const build = { type: "tool_result", callId: "b1", name: "build_site", ok: true, summary: "site rev 1", error: null };
    const id = rawRow([
      build,
      { type: "tool_call", callId: "k1", name: "check_site_future", input: { frameId: "f" } },
      { type: "tool_result", callId: "k1", name: "check_site_future", ok: true, summary: "3 pages fine", error: null },
      text,
    ]);
    const [m] = agent.listMessages(id);
    expect(m!.events).toEqual([
      build,
      { type: "tool_other", callId: "k1", name: "check_site_future", phase: "call" },
      { type: "tool_other", callId: "k1", name: "check_site_future", phase: "result", ok: true, summary: "3 pages fine" },
      text,
    ]);
  });

  it("a row with a malformed known event still throws", () => {
    const id = rawRow([{ type: "tool_result", callId: "b1", name: "build_site", ok: "yes" }]);
    expect(() => agent.listMessages(id)).toThrow();
  });

  it("appendMessage still refuses an unknown tool name and the read-only tool_other", () => {
    const c = agent.createConversation("canvas:p1", "t");
    expect(() => agent.appendMessage({ conversationId: c.id, role: "assistant", text: "x", events: [{ type: "tool_call", callId: "k1", name: "check_site_future", input: {} } as never] })).toThrow();
    expect(() => agent.appendMessage({ conversationId: c.id, role: "assistant", text: "x", events: [{ type: "tool_other", callId: "k1", name: "check_site_future", phase: "call" }] })).toThrow();
    expect(store.db.prepare("SELECT count(*) AS n FROM agent_messages").get()).toEqual({ n: 0 });
  });
});

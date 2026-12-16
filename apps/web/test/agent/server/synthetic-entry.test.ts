// @vitest-environment node
/**
 * The CLI writes a `<synthetic>` "No response requested." entry into a session cut off after a tool result (seen in a
 * real session file, 2026-12-14). A fake stream replays it: the runner must never show or store it (E3c).
 */
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import type { ChatEvent } from "@stash/schema";
import { FAKE, ndjson, post, tempStore } from "./helpers";

const dir = tempStore("synthetic");
const chat = await import("@/app/api/agent/chat/route");
const { settleJobs } = await import("@/agent-server/state");
const LIB = { type: "library" } as const;
const CTX = { surface: "library", selectedNodeIds: [], itemIds: [] } as const;

async function run(message: string) {
  process.env.STASH_CLAUDE_BIN = FAKE("paced");
  const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message, context: CTX }));
  expect(res.status).toBe(200);
  const events = await ndjson(res).rest();
  return { events, last: events.at(-1) as ChatEvent };
}

afterAll(async () => {
  await settleJobs();
  rmSync(dir, { recursive: true, force: true });
});

describe("the entry a resumed session holds (E3c)", () => {
  const conv = import("@/app/api/agent/conversations/[id]/route");
  const SYNTHETIC = "No response requested.";
  const stored = async (id: string) =>
    ((await (await (await conv).GET(new Request(`http://127.0.0.1:5351/api/agent/conversations/x?scope=library`), { params: Promise.resolve({ id }) })).json()) as {
      messages: { role: string; text: string; events: ChatEvent[] }[];
    }).messages.at(-1)!;

  it("is never shown or stored when the stream replays it before a real reply", async () => {
    const { events, last } = await run("pace synthetic");
    expect(JSON.stringify(events)).not.toContain(SYNTHETIC);
    expect(last).toMatchObject({ type: "done", answer: "Checked the canvas; picking up where I stopped." });
    const reply = await stored((events[0] as Extract<ChatEvent, { type: "start" }>).conversationId);
    expect(reply.text).toBe("Checked the canvas; picking up where I stopped.");
  });

  // Fixback D item 2: an answer that is only the filler is not a blank success; the turn says it ended without one.
  const NO_ANSWER = "The agent ended without an answer. You can send the message again.";

  it("when it is the turn's only answer, the turn ends with a plain error line, stored, and logs reason error", async () => {
    const { vi } = await import("vitest");
    const spy = vi.spyOn(console, "info");
    try {
      const { events, last } = await run("pace synthetic-end");
      expect(JSON.stringify(events)).not.toContain(SYNTHETIC);
      expect(last).toEqual({ type: "error", code: "agent_error", message: NO_ANSWER });
      const start = events[0] as Extract<ChatEvent, { type: "start" }>;
      const reply = await stored(start.conversationId);
      expect(reply.text).toBe("");
      expect(reply.events.filter((e) => e.type === "error")).toEqual([{ type: "error", code: "agent_error", message: NO_ANSWER }]);
      const mine = spy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[agent] run end ") && l.includes(start.runId));
      expect(mine.map((l) => (JSON.parse(l.slice("[agent] run end ".length)) as { reason: string }).reason)).toEqual(["error"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("is not published or stored when the filler arrives as text deltas of a <synthetic> message (item 3)", async () => {
    const { events, last } = await run("pace synthetic-delta");
    expect(JSON.stringify(events)).not.toContain(SYNTHETIC);
    expect(last).toEqual({ type: "error", code: "agent_error", message: NO_ANSWER });
    const reply = await stored((events[0] as Extract<ChatEvent, { type: "start" }>).conversationId);
    expect(reply.text).not.toContain(SYNTHETIC);
  });

  it("a <synthetic> message that is not the filler (an API error text) still shows when its full entry arrives", async () => {
    const { events, last } = await run("pace synthetic-api");
    expect(events.filter((e) => e.type === "text_delta")).toEqual([]);
    expect(events.filter((e) => e.type === "text")).toEqual([{ type: "text", text: "API Error: the service is overloaded." }]);
    expect(last).toMatchObject({ type: "done", answer: "API Error: the service is overloaded." });
    const reply = await stored((events[0] as Extract<ChatEvent, { type: "start" }>).conversationId);
    expect(reply.text).toBe("API Error: the service is overloaded.");
  });
});

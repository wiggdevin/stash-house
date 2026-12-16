// @vitest-environment node
/**
 * Every run that got a run id writes exactly one run-end line (fixback D item 4): the arrival tray panel turn, and the
 * failures while the conversation is created, the user message is appended, or the source set is built. The source-set
 * failure also leaves a stored assistant error, so the user message is not left without a reply.
 */
import { rmSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { AgentStore } from "@stash/data";
import type { ChatEvent } from "@stash/schema";
import { FAKE, ndjson, post, tempStore } from "./helpers";

const fail = vi.hoisted(() => ({ sourceSet: false }));
vi.mock("@/agent-server/placeholders", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/agent-server/placeholders")>();
  return {
    ...real,
    realSourceSet: (...a: Parameters<typeof real.realSourceSet>) => {
      if (fail.sourceSet) throw new Error("source set failed");
      return real.realSourceSet(...a);
    },
  };
});

const dir = tempStore("run-end-paths");
process.env.STASH_CLAUDE_BIN = FAKE("paced");
const chat = await import("@/app/api/agent/chat/route");
const conv = await import("@/app/api/agent/conversations/[id]/route");
const { settleJobs } = await import("@/agent-server/state");

const LIB = { type: "library" } as const;
const CTX = { surface: "library", selectedNodeIds: [], itemIds: [] } as const;
const send = (message: string, conversationId?: string) => chat.POST(post("/api/agent/chat", { scope: LIB, message, context: CTX, ...(conversationId ? { conversationId } : {}) }));
const history = async (id: string) =>
  ((await (await conv.GET(new Request("http://127.0.0.1:5351/api/agent/conversations/x?scope=library"), { params: Promise.resolve({ id }) })).json()) as {
    messages: { role: string; text: string; events: ChatEvent[] }[];
  }).messages;

/** Run-end lines written while `fn` runs. */
async function endLines(fn: () => Promise<unknown>) {
  const spy = vi.spyOn(console, "info");
  try {
    await fn();
    return spy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[agent] run end ")).map((l) => JSON.parse(l.slice("[agent] run end ".length)) as { runId: string; reason: string });
  } finally {
    spy.mockRestore();
  }
}

afterEach(() => {
  fail.sourceSet = false;
  vi.restoreAllMocks();
});

afterAll(async () => {
  await settleJobs();
  rmSync(dir, { recursive: true, force: true });
});

describe("one run-end line on every path (item 4)", () => {
  it("the arrival tray panel turn", async () => {
    let events: ChatEvent[] = [];
    const lines = await endLines(async () => {
      events = await ndjson(await send("sort recent saves")).rest();
    });
    expect(events.map((e) => e.type)).toEqual(["start", "panel", "done"]);
    const runId = (events[0] as Extract<ChatEvent, { type: "start" }>).runId;
    expect(lines).toEqual([expect.objectContaining({ runId, reason: "finished" })]);
  });

  it("a failure while the conversation is created", async () => {
    vi.spyOn(AgentStore.prototype, "createConversation").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    let status = 0;
    const lines = await endLines(async () => {
      status = (await send("pace steady 10 1")).status;
    });
    expect(status).toBe(500);
    expect(lines).toEqual([expect.objectContaining({ runId: expect.stringMatching(/^r_/), reason: "error" })]);
  });

  it("a failure while the user message is appended", async () => {
    vi.spyOn(AgentStore.prototype, "appendMessage").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    let status = 0;
    const lines = await endLines(async () => {
      status = (await send("pace steady 10 1")).status;
    });
    expect(status).toBe(500);
    expect(lines).toEqual([expect.objectContaining({ runId: expect.stringMatching(/^r_/), reason: "error" })]);
  });

  it("a failure while the source set is built: one end line and a stored assistant error", async () => {
    // A first turn makes the conversation, so the failed turn can be read back.
    const first = await ndjson(await send("pace steady 10 1")).rest();
    const conversationId = (first[0] as Extract<ChatEvent, { type: "start" }>).conversationId;
    fail.sourceSet = true;
    let res: Response | undefined;
    const lines = await endLines(async () => {
      res = await send("pace steady 10 1", conversationId);
    });
    expect(res!.status).toBe(500);
    expect(await res!.json()).toMatchObject({ code: "agent_error" });
    expect(lines).toEqual([expect.objectContaining({ runId: expect.stringMatching(/^r_/), reason: "error" })]);
    const messages = await history(conversationId);
    expect(messages.slice(-2)).toEqual([
      expect.objectContaining({ role: "user", text: "pace steady 10 1" }),
      expect.objectContaining({ role: "assistant", events: [{ type: "error", code: "agent_error", message: "The agent could not start." }] }),
    ]);
    fail.sourceSet = false;
    // The scope is free again.
    expect((await ndjson(await send("pace steady 10 1", conversationId)).rest()).at(-1)).toMatchObject({ type: "done" });
  });
});

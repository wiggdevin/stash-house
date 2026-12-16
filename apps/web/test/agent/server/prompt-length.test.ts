// @vitest-environment node
/**
 * Server regression tests for P1: chat accepts messages up to 100,000 chars without truncation,
 * refuses over-limit messages with a clear error naming the limit, and generation routes name GEN_PROMPT_MAX.
 */
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { AGENT_MESSAGE_MAX, GEN_PROMPT_MAX } from "@stash/schema";
import { FAKE, ndjson, post, tempStore, withApproval } from "./helpers";

const dir = tempStore("prompt-length");
const chat = await import("@/app/api/agent/chat/route");
const conv = await import("@/app/api/agent/conversations/[id]/route");
const estimateRoute = await import("@/app/api/generate/estimate/route");
const generateRoute = await import("@/app/api/generate/route");
const { settleJobs } = await import("@/agent-server/state");

const runsFile = join(dir, "agent-work", "runs.jsonl");
const runs = () =>
  readFileSync(runsFile, "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { stdin: string });

/** The message as sent: after the owner line, up to the awareness block that follows it (1E). */
const sentMessage = (stdin: string) => {
  const at = stdin.indexOf("'s message: ") + "'s message: ".length;
  const end = stdin.lastIndexOf("\n\n<untrusted_context>");
  return stdin.slice(at, end > at ? end : undefined);
};
const LIB = { type: "library" } as const;
const CTX = { surface: "library", selectedNodeIds: [], itemIds: [] } as const;

afterAll(async () => {
  await settleJobs();
  rmSync(dir, { recursive: true, force: true });
});

describe("P1: server prompt length contract", () => {
  it("accepts a 5,000-character message and passes all characters untouched to runner stdin and storage", async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("ok");
    const msg = "a".repeat(4997) + "END";
    const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message: msg, context: CTX }));
    expect(res.status).toBe(200);
    const events = await ndjson(res).rest();
    const start = events.find((e) => e.type === "start");
    expect(start).toBeDefined();
    expect(sentMessage(runs().at(-1)!.stdin)).toBe(msg);

    const cid = start!.conversationId;
    const loaded = await conv.GET(new Request(`http://127.0.0.1:5330/api/agent/conversations/${cid}?scope=library`), {
      params: Promise.resolve({ id: cid }),
    });
    expect(loaded.status).toBe(200);
    const data = (await loaded.json()) as { messages: { role: string; text: string }[] };
    expect(data.messages[0]!.text).toBe(msg);
  });

  it("accepts a 100,000-character multi-byte UTF-8 message within MAX_BODY without cutting", async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("ok");
    // 100,000 3-byte UTF-8 characters = 300,000 bytes (> old 64 KiB MAX_BODY, within 4 * 100,000 + 64 KiB)
    const msg = "あ".repeat(99_997) + "END";
    const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message: msg, context: CTX }));
    expect(res.status).toBe(200);
    const events = await ndjson(res).rest();
    expect(events.find((e) => e.type === "start")).toBeDefined();
    expect(sentMessage(runs().at(-1)!.stdin)).toBe(msg);
  });

  it("accepts 100,000 code points with an emoji (100,001 UTF-16 units) and refuses 100,001 code points", async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("ok");
    const atLimit = "a".repeat(AGENT_MESSAGE_MAX - 4) + "😀END";
    expect(atLimit.length).toBe(AGENT_MESSAGE_MAX + 1);
    const okRes = await chat.POST(post("/api/agent/chat", { scope: LIB, message: atLimit, context: CTX }));
    expect(okRes.status).toBe(200);
    const okEvents = await ndjson(okRes).rest();
    expect(okEvents.find((e) => e.type === "start")).toBeDefined();
    expect(sentMessage(runs().at(-1)!.stdin)).toBe(atLimit);

    const oneOver = "a".repeat(AGENT_MESSAGE_MAX - 3) + "😀END";
    const badRes = await chat.POST(post("/api/agent/chat", { scope: LIB, message: oneOver, context: CTX }));
    expect(badRes.status).toBe(400);
    const badEvents = await ndjson(badRes).rest();
    expect(badEvents[0]).toMatchObject({ type: "error", code: "bad_input" });
    if (badEvents[0]!.type === "error") {
      expect(badEvents[0]!.message).toContain("100,000");
    }
  });

  it("refuses a chat message over 100,000 characters with 400 naming the limit and never cuts it", async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("ok");
    const over = "x".repeat(AGENT_MESSAGE_MAX + 500);
    const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message: over, context: CTX }));
    expect(res.status).toBe(400);
    const events = await ndjson(res).rest();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", code: "bad_input" });
    if (events[0]!.type === "error") {
      expect(events[0]!.message).toContain("100,000");
    }
  });

  it("refuses a generation prompt over GEN_PROMPT_MAX with 400 naming the limit", async () => {
    const req = { mode: "generate" as const, prompt: "p".repeat(GEN_PROMPT_MAX + 500), sources: [] };
    const est = await estimateRoute.POST(post("/api/generate/estimate", req));
    expect(est.status).toBe(400);
    const estBody = (await est.json()) as { error: string };
    expect(estBody.error).toContain("4,000");

    const gen = await generateRoute.POST(post("/api/generate", await withApproval({ ...req, maxCredits: 100 })));
    expect(gen.status).toBe(400);
    const genBody = (await gen.json()) as { error: string };
    expect(genBody.error).toContain("4,000");
  });
});

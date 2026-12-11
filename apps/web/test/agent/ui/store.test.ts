import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores, getSession, sendChat, stopChat } from "@/agent-ui/store";
import { CONV, controlledBody, json, mockFetch, ndjson } from "./helpers";

const SCOPE = { type: "canvas" as const, canvasId: "main" };
const CTX = { surface: "canvas" as const, selectedNodeIds: [], itemIds: [] };

afterEach(() => {
  __resetAgentStores();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("send right after Stop (audit 2026-12-08)", () => {
  it("audit 8: Stop after acceptance keeps the thread before its first stream event", async () => {
    const body = controlledBody();
    let requests = 0;
    const f = mockFetch({ "POST /api/agent/chat": () => ++requests === 1
      ? new Response(body.body, { headers: { "content-type": "application/x-ndjson", "x-stash-conversation-id": CONV } })
      : ndjson(`${JSON.stringify({ type: "done", conversationId: CONV, answer: "ok" })}\n`),
    });
    const first = sendChat(SCOPE, "one", CTX);
    try {
      await vi.waitFor(() => expect(getSession(SCOPE).conversationId).toBe(CONV));
    } finally {
      stopChat(SCOPE);
      await first;
    }
    await sendChat(SCOPE, "two", CTX);
    expect(f.find("POST", "/api/agent/chat")[1]?.body).toMatchObject({ conversationId: CONV });
    expect(getSession(SCOPE).turns.flatMap((turn) => turn.role === "user" ? [turn.text] : [])).toEqual(["one", "two"]);
  });

  it("a draft refused in New chat is not carried into the thread the next send creates (review B W1)", async () => {
    vi.useFakeTimers();
    let n = 0;
    const done = [{ type: "start", conversationId: CONV, runId: "r_1", model: "claude-opus-5-5" }, { type: "done", conversationId: CONV, answer: "ok" }].map((e) => JSON.stringify(e)).join("\n") + "\n";
    mockFetch({ "POST /api/agent/chat": () => (++n === 1 ? json({ error: "busy", code: "busy" }, 409) : ndjson(done)) });
    const first = sendChat(SCOPE, "first draft", CTX);
    await vi.advanceTimersByTimeAsync(3100);
    await first;
    expect(getSession(SCOPE).unsent.map((t) => [t.conversationId, t.user.text])).toEqual([[null, "first draft"]]);
    const second = sendChat(SCOPE, "second", CTX);
    await vi.advanceTimersByTimeAsync(3100);
    await second;
    expect(getSession(SCOPE).conversationId).toBe(CONV);
    expect(getSession(SCOPE).unsent).toEqual([]);
  });

  it("waits out the stopping run once when the server still says busy", async () => {
    vi.useFakeTimers();
    let n = 0;
    const done = [{ type: "start", conversationId: CONV, runId: "r_1", model: "claude-opus-5-5" }, { type: "text", text: "ok" }, { type: "done", conversationId: CONV, answer: "ok" }].map((e) => JSON.stringify(e)).join("\n") + "\n";
    const f = mockFetch({
      "POST /api/agent/chat": (call) => {
        n += 1;
        if (n === 1) return new Promise<Response>((_, reject) => call.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
        if (n === 2) return json({ error: "busy", code: "busy" }, 409);
        return ndjson(done);
      },
    });
    const first = sendChat(SCOPE, "one", CTX);
    await vi.advanceTimersByTimeAsync(0);
    stopChat(SCOPE);
    await first;
    const second = sendChat(SCOPE, "two", CTX);
    await vi.advanceTimersByTimeAsync(3100);
    await second;
    expect(f.find("POST", "/api/agent/chat")).toHaveLength(3);
    expect(getSession(SCOPE).turns.flatMap((turn) => turn.role === "user" ? [turn.text] : [])).toEqual(["two"]);
    expect(getSession(SCOPE).conversationId).toBe(CONV);
    const last = getSession(SCOPE).turns.at(-1);
    expect(last?.role === "assistant" && [last.status, last.error]).toEqual(["done", null]);
  });
});

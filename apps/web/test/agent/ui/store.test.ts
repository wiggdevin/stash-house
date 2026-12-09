import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores, getSession, sendChat, stopChat } from "@/agent-ui/store";
import { CONV, json, mockFetch, ndjson } from "./helpers";

const SCOPE = { type: "canvas" as const, canvasId: "main" };
const CTX = { surface: "canvas" as const, selectedNodeIds: [], itemIds: [] };

afterEach(() => {
  __resetAgentStores();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("send right after Stop (audit 2026-12-08)", () => {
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
    const last = getSession(SCOPE).turns.at(-1);
    expect(last?.role === "assistant" && [last.status, last.error]).toEqual(["done", null]);
  });
});

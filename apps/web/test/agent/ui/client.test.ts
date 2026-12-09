import { ChatEventSchema, type ChatEvent } from "@stash/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentHttpError, estimate, generate, parseChatLine, pollJob, streamChat } from "@/agent-ui/client";
import { CONV, chunkedBody, controlledBody, estimateOf, fixture, jobOf, json, mockFetch, ndjson } from "./helpers";

afterEach(() => vi.unstubAllGlobals());

const REQ = { scope: { type: "canvas" as const, canvasId: "main" }, message: "hi", context: { surface: "canvas" as const, selectedNodeIds: [], itemIds: [] } };

async function collect(it: AsyncIterable<ChatEvent>) {
  const out: ChatEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

describe("recorded fixture", () => {
  it("is valid except for the two lines meant to be dropped", () => {
    const lines = fixture("chat-run.ndjson").trim().split("\n");
    const bad = lines.filter((l) => {
      try {
        return !ChatEventSchema.safeParse(JSON.parse(l)).success;
      } catch {
        return true;
      }
    });
    expect(lines).toHaveLength(20);
    expect(bad).toEqual(["this line is not json {", '{"type":"unknown_event","text":"dropped too"}']);
  });
});

describe("streamChat", () => {
  it("parses recorded NDJSON split across chunks, drops the malformed lines and reads a final line without a newline", async () => {
    const text = fixture("chat-run.ndjson").trimEnd(); // no final "\n"
    const f = mockFetch({ "POST /api/agent/chat": () => ndjson(chunkedBody(text, 7)) });
    const events = await collect(streamChat(REQ, new AbortController().signal));
    expect(events).toHaveLength(18);
    expect(events.map((e) => e.type)).toEqual([
      "start", "tools", "text_delta", "text_delta", "text", "tool_call", "tool_result", "tool_call", "tool_result",
      "estimate", "tool_call", "generation", "tool_result", "generation", "text_delta", "text_delta", "text", "done",
    ]);
    expect(events.at(-1)).toEqual({ type: "done", conversationId: CONV, answer: "Done: I remixed **Blue hour** at dusk." });
    const call = f.find("POST", "/api/agent/chat")[0]!;
    expect(call.body).toEqual(REQ);
  });

  it("drops blank, non-JSON and unknown lines one by one", () => {
    expect(parseChatLine("")).toBeNull();
    expect(parseChatLine("{nope")).toBeNull();
    expect(parseChatLine('{"type":"text_delta"}')).toBeNull();
    expect(parseChatLine('{"type":"text_delta","text":"ok"}')).toEqual({ type: "text_delta", text: "ok" });
  });

  it("throws the server's error on a non-stream reply (501 stub, 409 busy)", async () => {
    mockFetch({ "POST /api/agent/chat": () => json({ error: "not implemented yet (Agent-A)" }, 501) });
    const err = await collect(streamChat(REQ, new AbortController().signal)).catch((e) => e);
    expect(err).toBeInstanceOf(AgentHttpError);
    expect(err.status).toBe(501);
    expect(err.unavailable).toBe(true);
    mockFetch({ "POST /api/agent/chat": () => json({ error: "busy", code: "busy" }, 409) });
    const busy = await collect(streamChat(REQ, new AbortController().signal)).catch((e) => e);
    expect(busy.code).toBe("busy");
  });

  it("shows the message of a refused chat (one NDJSON error line)", async () => {
    const body = JSON.stringify({ type: "error", message: "A run is already going here.", code: "busy" }) + "\n";
    mockFetch({ "POST /api/agent/chat": () => new Response(body, { status: 409, headers: { "content-type": "application/x-ndjson" } }) });
    const err = await collect(streamChat(REQ, new AbortController().signal)).catch((e) => e);
    expect(err).toBeInstanceOf(AgentHttpError);
    expect(err.message).toBe("A run is already going here.");
    expect(err.code).toBe("busy");
  });

  it("ends as soon as the signal aborts, even when the body never closes", async () => {
    const body = controlledBody();
    const f = mockFetch({ "POST /api/agent/chat": () => ndjson(body.body) });
    const ctl = new AbortController();
    const seen: ChatEvent[] = [];
    const done = (async () => {
      for await (const e of streamChat(REQ, ctl.signal)) {
        seen.push(e);
        if (e.type === "text_delta") ctl.abort();
      }
    })();
    body.push('{"type":"start","conversationId":"' + CONV + '","runId":"r","model":"claude-opus-5-5"}');
    body.push('{"type":"text_delta","text":"a"}');
    await done; // resolves without close()
    expect(seen.map((e) => e.type)).toEqual(["start", "text_delta"]);
    expect(f.calls[0]!.signal?.aborted).toBe(true);
    expect(body.cancelled).toBe(true);
  });
});

describe("generation calls", () => {
  it("estimate and generate post the request; a 409 carries its code", async () => {
    const f = mockFetch({
      "POST /api/generate/estimate": () => json({ estimate: estimateOf() }),
      "POST /api/generate": ({ body }) =>
        (body as { maxCredits: number }).maxCredits < 2 ? json({ error: "estimate changed", code: "estimate_changed" }, 409) : json({ job: jobOf() }, 202),
    });
    const req = { mode: "generate" as const, prompt: "a red chair", sources: [] };
    const approved = { provider: "mock" as const, model: "mock-image-1", resolution: "1k", quality: null, aspect: "1:1", sourceCount: 0, credits: 2 };
    expect((await estimate(req)).credits).toBe(2);
    expect((await generate({ ...req, maxCredits: 2, approved })).id).toBe(jobOf().id);
    const err = await generate({ ...req, maxCredits: 1, approved: { ...approved, credits: 1 } }).catch((e) => e);
    expect(err).toBeInstanceOf(AgentHttpError);
    expect(err.code).toBe("estimate_changed");
    expect(f.find("POST", "/api/generate")).toHaveLength(2);
  });

  it("pollJob polls GET /api/generate/:id until a final status", async () => {
    const states = ["in_progress", "in_progress", "success"] as const;
    let n = 0;
    const f = mockFetch({ "GET /api/generate/*": () => json({ job: jobOf({ status: states[Math.min(n++, 2)] }) }) });
    const seen: string[] = [];
    const final = await pollJob(jobOf(), { intervalMs: 1, onUpdate: (j) => seen.push(j.status) });
    expect(final.status).toBe("success");
    expect(seen).toEqual(["initiated", "in_progress", "in_progress", "success"]);
    expect(f.calls.every((c) => c.url === `/api/generate/${jobOf().id}`)).toBe(true);
  });
});

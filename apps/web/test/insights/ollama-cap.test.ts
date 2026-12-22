// @vitest-environment node
// Review of feat/vu-insights at 949c02d, item 19: a reply with no declared length is read as a stream and stopped at
// the cap, never buffered whole first. fetch is stubbed: nothing contacts a real model or the network.
import { afterEach, describe, expect, it, vi } from "vitest";
import { embedTexts, MAX_RESPONSE, ModelOutputError, setOllamaTransport } from "@/insights-server/ollama";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("19: the model reply size cap", () => {
  it("stops reading an undeclared-length reply at the cap and cancels the rest", async () => {
    vi.stubEnv("STASH_OLLAMA_URL", "http://127.0.0.1:9");
    setOllamaTransport(null);
    const CHUNK = 256 * 1024, chunk = new Uint8Array(CHUNK).fill(0x20);
    let pulled = 0, cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(c) { pulled += CHUNK; c.enqueue(chunk); if (pulled >= 64 * 1024 * 1024) c.close(); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200, headers: { "content-type": "application/json" } })));
    const err = await embedTexts(["x"]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelOutputError);
    expect((err as Error).message).toMatch(/too large/);
    expect(pulled).toBeLessThanOrEqual(MAX_RESPONSE + 2 * CHUNK);
    expect(cancelled).toBe(true);
  });
  it("still reads an ordinary reply", async () => {
    vi.stubEnv("STASH_OLLAMA_URL", "http://127.0.0.1:9");
    setOllamaTransport(null);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ embeddings: [[0.5, 0.25]] }), { status: 200 })));
    expect(await embedTexts(["x"])).toEqual([[0.5, 0.25]]);
  });
});

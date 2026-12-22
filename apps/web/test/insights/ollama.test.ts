// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { ollamaBase } from "@/insights-server/env";
import { CAPTION_LIMITS, CAPTIONS_PER_LOAD, captionImage, documentText, embedTexts, ModelOutputError, ModelUnavailableError, modelState, queryText, setOllamaTransport, validateCaption } from "@/insights-server/ollama";

afterEach(() => { setOllamaTransport(null); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("ollama client", () => {
  it("accepts only plain-http loopback addresses", () => {
    const at = (v: string) => { vi.stubEnv("STASH_OLLAMA_URL", v); return ollamaBase()?.href ?? null; };
    expect([at("http://127.0.0.1:11434"), at("http://localhost:1"), at("http://[::1]:2")]).toEqual(["http://127.0.0.1:11434/", "http://localhost:1/", "http://[::1]:2/"]);
    expect([at("https://127.0.0.1:1"), at("http://10.0.0.5:11434"), at("http://example.com"), at("http://u:p@127.0.0.1:1"), at("off"), at("nonsense")]).toEqual([null, null, null, null, null, null]);
  });

  it("under test the default client reaches nothing: the configured port is dead, so a call fails as unavailable", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    vi.stubEnv("STASH_OLLAMA_URL", "off");
    await expect(embedTexts(["x"])).rejects.toBeInstanceOf(ModelUnavailableError);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(modelState().state).toBe("off");
  });

  it("validates and caps caption output, and treats it as data", () => {
    const long = "x".repeat(500);
    const c = validateCaption({ title: `"${long}"`, caption: `line\u0000one\nnext ${long}`, tags: ["#Sunset", "SUNSET", "a", 5, ...Array.from({ length: 20 }, (_, i) => `tag${i}`)] });
    expect([c.title.length <= CAPTION_LIMITS.title, c.caption.length <= CAPTION_LIMITS.caption, /[\u0000\n]/.test(c.caption)]).toEqual([true, true, false]);
    expect(c.tags[0]).toBe("sunset");
    expect(c.tags.length).toBe(CAPTION_LIMITS.tags);
    expect(() => validateCaption("not json")).toThrow(ModelOutputError);
    expect(() => validateCaption({ title: "", caption: "x", tags: [] })).toThrow(ModelOutputError);
  });

  it("has the model unloaded with every so many pictures, so its memory does not keep growing", async () => {
    const keep: unknown[] = [];
    setOllamaTransport(async (req) => { keep.push(req.body.keep_alive); return { message: { content: JSON.stringify({ title: "A", caption: "B", tags: [] }) } }; });
    for (let i = 0; i < CAPTIONS_PER_LOAD * 2 + 1; i++) await captionImage(new Uint8Array([1]));
    expect(keep.flatMap((k, i) => (k === 0 ? [i + 1] : []))).toEqual([CAPTIONS_PER_LOAD, CAPTIONS_PER_LOAD * 2]);
    expect(new Set(keep)).toEqual(new Set(["5m", 0]));
  });

  it("asks again when the unloading request fails, or another picture was running beside it", async () => {
    const keep: unknown[] = [], reply = { message: { content: JSON.stringify({ title: "A", caption: "B", tags: [] }) } }, one = () => captionImage(new Uint8Array([1]));
    let next: () => Promise<unknown> = async () => reply;
    setOllamaTransport((req) => { keep.push(req.body.keep_alive); return next(); });
    for (let i = 1; i < CAPTIONS_PER_LOAD; i++) await one();
    next = async () => { throw new Error("lost"); };
    await expect(one()).rejects.toBeInstanceOf(ModelUnavailableError);
    const ends: Array<() => void> = [];
    next = () => new Promise((end) => ends.push(() => end(reply)));
    const first = one(), second = one();
    ends[0]!(); await first;
    ends[1]!(); await second;
    next = async () => reply;
    await one();
    expect(keep.slice(CAPTIONS_PER_LOAD - 1)).toEqual([0, 0, 0, "5m"]);
  });

  it("sends the pinned request shape and aborts on the caller's signal", async () => {
    const seen: Array<{ path: string; body: Record<string, unknown> }> = [];
    setOllamaTransport(async (req) => {
      seen.push(req);
      req.signal?.throwIfAborted();
      return req.path === "/api/chat" ? { message: { content: JSON.stringify({ title: "A", caption: "B", tags: ["c"] }) } } : { embeddings: [[1, 2]] };
    });
    await captionImage(new Uint8Array([1, 2, 3]));
    expect(seen[0]!.body).toMatchObject({ model: "qwen3.5:4b", think: false, stream: false, options: { temperature: 0 }, format: { type: "object" } });
    expect(await embedTexts([documentText("t", "c", ["a"])])).toEqual([[1, 2]]);
    expect(seen[1]!.body).toMatchObject({ model: "embeddinggemma", input: ["title: t | text: c a"] });
    expect(queryText("blue  hour")).toBe("task: search result | query: blue hour");
    const ctl = new AbortController(); ctl.abort(new Error("stop"));
    await expect(embedTexts(["x"], ctl.signal)).rejects.toThrow("stop");
    setOllamaTransport(async () => ({ embeddings: [["nan"]] }));
    await expect(embedTexts(["x"])).rejects.toBeInstanceOf(ModelOutputError);
  });
});

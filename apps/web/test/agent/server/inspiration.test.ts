import { startTestSync, withFixtureDoc } from "../../../../sync/test/fixture";
// @vitest-environment node
import { fixtureScope, sharedFixtureStore } from "../../fixture-store";
/**
 * Canvas and board as inspiration, over a real sync server with fake CLIs (nothing reaches a model) and the mock
 * image provider (spends nothing): the digest in the untrusted block, the start event's inspiration, the source set a
 * run may remix from, and a provider switch that starts a fresh session with a recap.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChatEvent } from "@stash/schema";
import { FAKE, ndjson, post, tempStore } from "./helpers";

const dir = tempStore("inspiration");
const { dataHome,getLibrary } = await import("@stash/data");
const { addLayer, addText, agentPlaceItem, createFrame, placeItem,layerSourceFor } = await import("@stash/doc");
const { startSyncServer } = await import("../../../../sync/src/server");
const chat = await import("@/app/api/agent/chat/route");
// Agent runs never start a generation (Neon review BLOCK 2): the allowed-source set is checked on the estimate route.
const estimateRoute = await import("@/app/api/generate/estimate/route");
const { settleJobs } = await import("@/agent-server/state");
const { allBoards, listItems } = await import("@/library/server/catalog");

let sync: Awaited<ReturnType<typeof startSyncServer>>;
const realHome = process.env.HOME;

beforeAll(async () => {
  sync = await startTestSync({ dbPath: join(dir, "canvas.db") });
  process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`;
  process.env.STASH_GEN_DAILY_CAP = "20";
},35000); // Allow bounded isolated-port acquisition.

afterAll(async () => {
  await settleJobs();
  await sync.stop();
  process.env.HOME = realHome;
  rmSync(dir, { recursive: true, force: true });
});

/** Local jpeg/png image items from the read-only catalog file (remix needs local media). */
function localImages(n: number): string[] {
  const raw = JSON.parse(readFileSync(join(dataHome(), "library.json"), "utf8"));
  const items: { id: string; kind: string; file?: string | null }[] = Array.isArray(raw) ? raw : raw.items;
  const ids = items.filter((i) => i.kind === "image" && /\.(jpe?g|png)$/i.test(i.file ?? "")).map((i) => i.id);
  if (ids.length < n) throw new Error(`the data home needs ${n} local image items`);
  return ids.slice(0, n);
}

const runs = () =>
  readFileSync(join(dir, "agent-work", "runs.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { argv: string[]; stdin: string });

/** The JSON inside <untrusted_context> of a recorded stdin. */
const block = (stdin: string) => JSON.parse(stdin.slice(stdin.indexOf("<untrusted_context>") + 19, stdin.indexOf("</untrusted_context>")).trim());

const send = (bin: string, body: Record<string, unknown>, signal?: AbortSignal) => {
  process.env.STASH_CLAUDE_BIN = FAKE(bin);
  return chat.POST(post("/api/agent/chat", { message: "What do these have in common? Suggest a palette.", ...body }, {}, signal));
};

const [A, B, C, OUTSIDE] = localImages(4) as [string, string, string, string];
const CANVAS = "insp-a";

describe("canvas as inspiration", () => {
  let nodeA = "";

  beforeAll(async () => {
    nodeA = await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => {
      const first = placeItem(doc, { itemId: A, itemKind: "image", x: 0, y: 0 }, "local-user");
      placeItem(doc, { itemId: B, itemKind: "image", x: 400, y: 0 }, "local-user");
      placeItem(doc, { itemId: C, itemKind: "image", x: 800, y: 0 }, "local-user");
      return first;
    });
  });

  const canvasBody = (selectedNodeIds: string[] = [], itemIds: string[] = []) => ({
    scope: { type: "canvas", canvasId: CANVAS },
    context: { surface: "canvas", selectedNodeIds, itemIds },
  });

  it("with nothing selected, every item on the canvas is the focus and goes into the untrusted digest", async () => {
    const events = await ndjson(await send("ok", canvasBody())).rest();
    const start = events[0] as Extract<ChatEvent, { type: "start" }>;
    expect(start).toMatchObject({ type: "start", provider: "claude", inspiration: { source: "canvas", count: 3, total: 3 } });
    const run = runs().at(-1)!;
    const data = block(run.stdin);
    expect(data.inspiration.source).toBe("canvas");
    expect(data.inspiration.items.map((r: { id: string }) => r.id).sort()).toEqual([A, B, C].sort());
    expect(Object.keys(data.inspiration.items[0]).sort()).toEqual(["colors", "id", "kind", "tags", "title", "typefaces"]);
    // The digest is data: it never reaches the system prompt.
    const system = run.argv[run.argv.indexOf("--append-system-prompt") + 1]!;
    expect(system).not.toContain(A);
    expect(system).toContain("view_items");
  });

  it("with a node selected, only that item is the focus", async () => {
    const events = await ndjson(await send("ok", canvasBody([nodeA], [A]))).rest();
    expect(events[0]).toMatchObject({ type: "start", inspiration: { source: "selection", count: 1 } });
    expect(block(runs().at(-1)!.stdin).inspiration.items.map((r: { id: string }) => r.id)).toEqual([A]);
  });

  it("an unselected canvas item may be a remix source", async () => {
    const stop = new AbortController();
    const stream = ndjson(await send("slow", canvasBody([nodeA], [A]), stop.signal));
    const start = (await stream.next()) as Extract<ChatEvent, { type: "start" }>;
    await stream.until((e) => e.type === "tools");
    const res = await estimateRoute.POST(post("/api/generate/estimate", { mode: "remix", prompt: "warmer", sources: [{ itemId: B }] }, { "x-stash-agent-run": start.runId }));
    expect(res.status).toBe(200);
    stop.abort();
    await stream.rest();
    await settleJobs();
  });

  it("remix of a source outside the canvas, board and selection is refused (403)", async () => {
    const stop = new AbortController();
    const stream = ndjson(await send("slow", canvasBody(), stop.signal));
    const start = (await stream.next()) as Extract<ChatEvent, { type: "start" }>;
    await stream.until((e) => e.type === "tools");
    const outside = await estimateRoute.POST(post("/api/generate/estimate", { mode: "remix", prompt: "warmer", sources: [{ itemId: OUTSIDE }] }, { "x-stash-agent-run": start.runId }));
    expect(outside.status).toBe(403);

    // A node this conversation's agent placed itself does not widen the set (no place-then-remix).
    await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => agentPlaceItem(doc, { itemId: OUTSIDE, itemKind: "image", x: 1200, y: 0 }, `agent:chat.${start.conversationId}`));
    const own = await estimateRoute.POST(post("/api/generate/estimate", { mode: "remix", prompt: "warmer", sources: [{ itemId: OUTSIDE }] }, { "x-stash-agent-run": start.runId }));
    expect(own.status).toBe(403);
    // generate_image references follow the same set.
    const ref = await estimateRoute.POST(post("/api/generate/estimate", { mode: "generate", prompt: "a poster", sources: [{ itemId: OUTSIDE }] }, { "x-stash-agent-run": start.runId }));
    expect(ref.status).toBe(403);
    stop.abort();
    await stream.rest();
  });
});

describe("frame layers count as items on the canvas", () => {
  it("a library image placed as a layer in a maker frame may be a remix source (QA 2026-12-09)", async () => {
    await withFixtureDoc(sync.hocuspocus, "insp-layer", (doc) => {
      const frame = createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 0, y: 0 }, "local-user");
      const source=layerSourceFor(getLibrary().item(A)!);
      if(typeof source==="string")throw new Error("fixture item has no drawable media");
      addLayer(doc, { frameId: frame, width: 400, height: 300, itemId: A, itemKind: "image", part: null, media:source.media,mediaKind:source.mediaKind }, "local-user");
    });
    const stop = new AbortController();
    const stream = ndjson(await send("slow", { scope: { type: "canvas", canvasId: "insp-layer" }, context: { surface: "canvas", selectedNodeIds: [], itemIds: [] } }, stop.signal));
    const start = (await stream.next()) as Extract<ChatEvent, { type: "start" }>;
    expect(start.inspiration).toMatchObject({ source: "canvas", count: 1 });
    await stream.until((e) => e.type === "tools");
    const res = await estimateRoute.POST(post("/api/generate/estimate", { mode: "remix", prompt: "warmer", sources: [{ itemId: A }] }, { "x-stash-agent-run": start.runId }));
    expect(res.status).toBe(200);
    stop.abort();
    await stream.rest();
    await settleJobs();
  });
});

describe("a selected frame is the focus, with real library rows inside and outside it (W1-D fix batch 1, WARN 7)", () => {
  const ids = { F: "", E: "", T: "" };
  beforeAll(async () => {
    await withFixtureDoc(sync.hocuspocus, "insp-frames", (doc) => {
      placeItem(doc, { itemId: B, itemKind: "image", x: 0, y: 3000 }, "local-user");
      placeItem(doc, { itemId: C, itemKind: "image", x: 600, y: 3000 }, "local-user");
      ids.F = createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 0, y: 0 }, "local-user");
      const source = layerSourceFor(getLibrary().item(A)!);
      if (typeof source === "string") throw new Error("fixture item has no drawable media");
      addLayer(doc, { frameId: ids.F, width: 400, height: 300, itemId: A, itemKind: "image", part: null, media: source.media, mediaKind: source.mediaKind }, "local-user");
      ids.E = createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 3000, y: 0 }, "local-user");
      ids.T = createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 6000, y: 0 }, "local-user");
      addText(doc, { frameId: ids.T, width: 300, height: 60, text: "Only words" }, "local-user");
    });
  });

  const focusOf = async (selectedNodeIds: string[]) => {
    const events = await ndjson(await send("ok", { scope: { type: "canvas", canvasId: "insp-frames" }, context: { surface: "canvas", selectedNodeIds, itemIds: [] } })).rest();
    return { start: events[0] as Extract<ChatEvent, { type: "start" }>, data: block(runs().at(-1)!.stdin) };
  };

  it("a frame with an image layer: only that layer's item, not the cards beside it", async () => {
    const { start, data } = await focusOf([ids.F]);
    expect(start.inspiration).toMatchObject({ source: "selection", count: 1, total: 1 });
    expect(data.inspiration.items.map((i: { id: string }) => i.id)).toEqual([A]);
  });

  it.each([
    ["an empty frame", "E"],
    ["a text-only frame", "T"],
  ] as const)("%s: the frame alone is the focus, no whole-canvas fallback", async (_n, k) => {
    const { start, data } = await focusOf([ids[k]]);
    expect(start.inspiration).toMatchObject({ source: "none", count: 0, total: 0, scope: { via: "selected", frameCount: 1 } });
    expect(data.inspiration.items).toEqual([]);
    expect(JSON.stringify(data.inspiration)).not.toContain(B);
    expect(JSON.stringify(data.inspiration)).not.toContain(C);
  });
});

describe("board as inspiration", () => {
  it("the library dock's boardId makes the board the focus", async () => {
    const board = allBoards(sharedFixtureStore()).find((b) => listItems({ board: b.id, limit: 1 }, sharedFixtureStore()).total > 0);
    if (!board) throw new Error("the data home needs a board with items");
    const events = await ndjson(
      await send("ok", { scope: { type: "library" }, context: { surface: "library", selectedNodeIds: [], itemIds: [], boardId: board.id } }),
    ).rest();
    const total = listItems({ board: board.id, limit: 1 }, sharedFixtureStore()).total;
    expect(events[0]).toMatchObject({ type: "start", inspiration: { source: "board", boardId: board.id, total } });
    const data = block(runs().at(-1)!.stdin);
    expect(data.inspiration.board).toEqual({ id: board.id, title: expect.any(String) });
    expect(data.inspiration.items.length).toBeGreaterThan(0);
  });
});

describe("model switch", () => {
  it("refuses a model that cannot run here with 503 before a conversation is made", async () => {
    const prev = process.env.STASH_AGY_BIN;
    process.env.STASH_AGY_BIN = "/nonexistent/agy";
    const res = await send("ok", { scope: { type: "library" }, context: { surface: "library" }, model: "gemini-4-neon-high" });
    expect(res.status).toBe(503);
    expect(await ndjson(res).rest()).toEqual([{ type: "error", code: "spawn_failed", message: expect.stringContaining("Antigravity") }]);
    process.env.STASH_AGY_BIN = prev;
  });

  it("starts a fresh session with a recap when the provider changes, and resumes the same provider", async () => {
    // A fake Codex login: the availability check tests the file exists; the fake CLI never reads it.
    const home = mkdtempSync(join(dir, "home-"));
    mkdirSync(join(home, ".codex"));
    writeFileSync(join(home, ".codex", "auth.json"), "{}");
    process.env.HOME = home;
    process.env.STASH_CODEX_BIN = FAKE("codex");
    const lib = { scope: { type: "library" }, context: { surface: "library", selectedNodeIds: [], itemIds: [] } };

    const first = await ndjson(await send("ok", { ...lib, message: "find red things" })).rest();
    const conversationId = (first[0] as Extract<ChatEvent, { type: "start" }>).conversationId;

    const gpt = await ndjson(await send("ok", { ...lib, conversationId, model: "gpt-6.3-astra", message: "and blue?" })).rest();
    expect(gpt[0]).toMatchObject({ type: "start", model: "gpt-6.3-astra", provider: "gpt" });
    expect(gpt.find((e) => e.type === "tool_call")).toMatchObject({ name: "search_library" });
    expect(gpt.at(-1)).toMatchObject({ type: "done", answer: "Codex answer." });
    const codexRuns = () =>
      readFileSync(join(dir, "agent-work", "codex-home", "work", "codex-runs.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { argv: string[]; stdin: string });
    const fresh = codexRuns().at(-1)!;
    expect(fresh.argv).not.toContain("resume");
    expect(fresh.argv.join(" ")).toContain("developer_instructions=");
    expect(block(fresh.stdin).recap).toEqual([
      { role: "user", text: "find red things" },
      { role: "assistant", text: "Found two." },
    ]);
    // The config the run used: priority tier, stash server only.
    expect(readFileSync(join(dir, "agent-work", "codex-home", "config.toml"), "utf8")).toContain('service_tier = "priority"');

    await ndjson(await send("ok", { ...lib, conversationId, model: "gpt-6.3-astra", message: "and green?" })).rest();
    const again = codexRuns().at(-1)!;
    expect(again.argv.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(again.argv.at(-2)).toBe("0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b");
    expect(block(again.stdin).recap).toBeUndefined();
    process.env.HOME = realHome;
  });
});

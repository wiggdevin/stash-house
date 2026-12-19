// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChatEvent } from "@stash/schema";
import { startTestSync, withFixtureDoc } from "../../../../sync/test/fixture";
import { sharedFixtureStore } from "../../fixture-store";
import { FAKE, ndjson, parseBlock, post, readRuns, systemArg, tempStore } from "./helpers";

const dir = tempStore("inspiration");
const { dataHome, getLibrary } = await import("@stash/data");
const { addLayer, addText, agentPlaceItem, createFrame, layerSourceFor, placeItem } = await import("@stash/doc");
const chat = await import("@/app/api/agent/chat/route");
const estimateRoute = await import("@/app/api/generate/estimate/route");
const { settleJobs } = await import("@/agent-server/state");
const { allBoards, listItems } = await import("@/library/server/catalog");

let sync: Awaited<ReturnType<typeof startTestSync>>;
const realHome = process.env.HOME;

beforeAll(async () => {
  sync = await startTestSync({ dbPath: join(dir, "canvas.db") });
  process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`;
  process.env.STASH_GEN_DAILY_CAP = "20";
}, 35_000);
afterAll(async () => { await settleJobs(); await sync.stop(); process.env.HOME = realHome; rmSync(dir, { recursive: true, force: true }); });

const localImages = (n: number) => {
  const raw = JSON.parse(readFileSync(join(dataHome(), "library.json"), "utf8"));
  return ((Array.isArray(raw) ? raw : raw.items) as { id: string; kind: string; file?: string | null }[])
    .filter((i) => i.kind === "image" && /\.(jpe?g|png)$/i.test(i.file ?? "")).map((i) => i.id).slice(0, n);
};
const send = (bin: string, body: Record<string, unknown>, signal?: AbortSignal) => {
  process.env.STASH_CLAUDE_BIN = FAKE(bin);
  return chat.POST(post("/api/agent/chat", { message: "What do these have in common? Suggest a palette.", ...body }, {}, signal));
};

const [A, B, C, OUTSIDE] = localImages(4) as [string, string, string, string];
const CANVAS = "insp-a";

describe("canvas, frame, board inspiration & model switch", () => {
  let nodeA = "";
  const ids = { F: "", E: "", T: "" };

  beforeAll(async () => {
    nodeA = await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => {
      const first = placeItem(doc, { itemId: A, itemKind: "image", x: 0, y: 0 }, "local-user");
      placeItem(doc, { itemId: B, itemKind: "image", x: 400, y: 0 }, "local-user");
      placeItem(doc, { itemId: C, itemKind: "image", x: 800, y: 0 }, "local-user");
      return first;
    });
    const srcA = layerSourceFor(getLibrary().item(A)!);
    if (typeof srcA === "string") throw new Error("no drawable media");
    await withFixtureDoc(sync.hocuspocus, "insp-layer", (doc) => {
      const f = createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 0, y: 0 }, "local-user");
      addLayer(doc, { frameId: f, width: 400, height: 300, itemId: A, itemKind: "image", part: null, media: srcA.media, mediaKind: srcA.mediaKind }, "local-user");
    });
    await withFixtureDoc(sync.hocuspocus, "insp-frames", (doc) => {
      placeItem(doc, { itemId: B, itemKind: "image", x: 0, y: 3000 }, "local-user");
      placeItem(doc, { itemId: C, itemKind: "image", x: 600, y: 3000 }, "local-user");
      ids.F = createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 0, y: 0 }, "local-user");
      addLayer(doc, { frameId: ids.F, width: 400, height: 300, itemId: A, itemKind: "image", part: null, media: srcA.media, mediaKind: srcA.mediaKind }, "local-user");
      ids.E = createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 3000, y: 0 }, "local-user");
      ids.T = createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 6000, y: 0 }, "local-user");
      addText(doc, { frameId: ids.T, width: 300, height: 60, text: "Only words" }, "local-user");
    });
  });

  const canvasBody = (selectedNodeIds: string[] = [], itemIds: string[] = [], canvasId = CANVAS) =>
    ({ scope: { type: "canvas", canvasId }, context: { surface: "canvas", selectedNodeIds, itemIds } });

  it("populates untrusted digest for canvas/selection/frames/board and gates remix/ref sources", async () => {
    const ev1 = await ndjson(await send("ok", canvasBody())).rest();
    expect(ev1[0]).toMatchObject({ type: "start", provider: "claude", inspiration: { source: "canvas", count: 3, total: 3 } });
    const run = readRuns(dir).at(-1)!, data = parseBlock(run.stdin);
    expect(data.inspiration.items.map((r: { id: string }) => r.id).sort()).toEqual([A, B, C].sort());
    expect(Object.keys(data.inspiration.items[0]).sort()).toEqual(["colors", "id", "kind", "tags", "title", "typefaces"]);
    expect(systemArg(run.argv)).not.toContain(A);
    expect(systemArg(run.argv)).toContain("view_items");

    const evSel = await ndjson(await send("ok", canvasBody([nodeA], [A]))).rest();
    expect(evSel[0]).toMatchObject({ type: "start", inspiration: { source: "selection", count: 1 } });
    expect(parseBlock(readRuns(dir).at(-1)!.stdin).inspiration.items.map((r: { id: string }) => r.id)).toEqual([A]);

    const stop = new AbortController();
    const s = ndjson(await send("slow", canvasBody([nodeA], [A]), stop.signal));
    const st = (await s.next()) as Extract<ChatEvent, { type: "start" }>;
    await s.until((e) => e.type === "tools");
    expect((await estimateRoute.POST(post("/api/generate/estimate", { mode: "remix", prompt: "warmer", sources: [{ itemId: B }] }, { "x-stash-agent-run": st.runId }))).status).toBe(200);
    expect((await estimateRoute.POST(post("/api/generate/estimate", { mode: "remix", prompt: "warmer", sources: [{ itemId: OUTSIDE }] }, { "x-stash-agent-run": st.runId }))).status).toBe(403);
    await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => agentPlaceItem(doc, { itemId: OUTSIDE, itemKind: "image", x: 1200, y: 0 }, `agent:chat.${st.conversationId}`));
    expect((await estimateRoute.POST(post("/api/generate/estimate", { mode: "remix", prompt: "warmer", sources: [{ itemId: OUTSIDE }] }, { "x-stash-agent-run": st.runId }))).status).toBe(403);
    expect((await estimateRoute.POST(post("/api/generate/estimate", { mode: "generate", prompt: "poster", sources: [{ itemId: OUTSIDE }] }, { "x-stash-agent-run": st.runId }))).status).toBe(403);
    stop.abort(); await s.rest();

    const stopL = new AbortController();
    const sL = ndjson(await send("slow", canvasBody([], [], "insp-layer"), stopL.signal));
    const stL = (await sL.next()) as Extract<ChatEvent, { type: "start" }>;
    expect(stL.inspiration).toMatchObject({ source: "canvas", count: 1 });
    await sL.until((e) => e.type === "tools");
    expect((await estimateRoute.POST(post("/api/generate/estimate", { mode: "remix", prompt: "warmer", sources: [{ itemId: A }] }, { "x-stash-agent-run": stL.runId }))).status).toBe(200);
    stopL.abort(); await sL.rest();

    const focusOf = async (sel: string[]) => {
      const evs = await ndjson(await send("ok", canvasBody(sel, [], "insp-frames"))).rest();
      return { start: evs[0] as Extract<ChatEvent, { type: "start" }>, data: parseBlock(readRuns(dir).at(-1)!.stdin) };
    };
    const fF = await focusOf([ids.F]);
    expect(fF.start.inspiration).toMatchObject({ source: "selection", count: 1, total: 1 });
    expect(fF.data.inspiration.items.map((i: { id: string }) => i.id)).toEqual([A]);
    for (const k of ["E", "T"] as const) {
      const r = await focusOf([ids[k]]);
      expect(r.start.inspiration).toMatchObject({ source: "none", count: 0, total: 0, scope: { via: "selected", frameCount: 1 } });
      expect(r.data.inspiration.items).toEqual([]);
      expect(JSON.stringify(r.data.inspiration)).not.toContain(B);
    }

    const board = allBoards(sharedFixtureStore()).find((b) => listItems({ board: b.id, limit: 1 }, sharedFixtureStore()).total > 0)!;
    const total = listItems({ board: board.id, limit: 1 }, sharedFixtureStore()).total;
    const evB = await ndjson(await send("ok", { scope: { type: "library" }, context: { surface: "library", selectedNodeIds: [], itemIds: [], boardId: board.id } })).rest();
    expect(evB[0]).toMatchObject({ type: "start", inspiration: { source: "board", boardId: board.id, total } });
    expect(parseBlock(readRuns(dir).at(-1)!.stdin).inspiration.board).toEqual({ id: board.id, title: expect.any(String) });
  });

  it("refuses unavailable models with 503 and recaps/resumes across provider switches", async () => {
    const prev = process.env.STASH_AGY_BIN;
    process.env.STASH_AGY_BIN = "/nonexistent/agy";
    const r503 = await send("ok", { scope: { type: "library" }, context: { surface: "library" }, model: "gemini-4-neon-high" });
    expect(r503.status).toBe(503);
    expect(await ndjson(r503).rest()).toEqual([{ type: "error", code: "spawn_failed", message: expect.stringContaining("Antigravity") }]);
    process.env.STASH_AGY_BIN = prev;

    const home = mkdtempSync(join(dir, "home-"));
    mkdirSync(join(home, ".codex")); writeFileSync(join(home, ".codex", "auth.json"), "{}");
    process.env.HOME = home; process.env.STASH_CODEX_BIN = FAKE("codex");
    const lib = { scope: { type: "library" }, context: { surface: "library", selectedNodeIds: [], itemIds: [] } };
    const cid = ((await ndjson(await send("ok", { ...lib, message: "find red things" })).rest())[0] as Extract<ChatEvent, { type: "start" }>).conversationId;

    const gpt = await ndjson(await send("ok", { ...lib, conversationId: cid, model: "gpt-6.3-astra", message: "and blue?" })).rest();
    expect(gpt[0]).toMatchObject({ type: "start", model: "gpt-6.3-astra", provider: "gpt" });
    expect(gpt.at(-1)).toMatchObject({ type: "done", answer: "Codex answer." });
    const fresh = readRuns(dir, "agent-work/codex-home/work/codex-runs.jsonl").at(-1)!;
    expect(fresh.argv).not.toContain("resume");
    expect(fresh.argv.join(" ")).toContain("developer_instructions=");
    expect(parseBlock(fresh.stdin).recap).toEqual([{ role: "user", text: "find red things" }, { role: "assistant", text: "Found two." }]);
    expect(readFileSync(join(dir, "agent-work", "codex-home", "config.toml"), "utf8")).toContain('service_tier = "priority"');

    await ndjson(await send("ok", { ...lib, conversationId: cid, model: "gpt-6.3-astra", message: "and green?" })).rest();
    const again = readRuns(dir, "agent-work/codex-home/work/codex-runs.jsonl").at(-1)!;
    expect(again.argv.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(again.argv.at(-2)).toBe("0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b");
    expect(parseBlock(again.stdin).recap).toBeUndefined();
    process.env.HOME = realHome;
  });
});

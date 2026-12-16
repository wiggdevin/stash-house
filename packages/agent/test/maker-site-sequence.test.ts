/**
 * M15 ask 5: an ordered run of selected stills counts as one direction entry in build_site. The representative itemId
 * is first in `sequence`; every member is checked against the same selection (overlap, unselected, left out, not an
 * image), all problems in one reply, before a build unit is spent. The sequence is not stored in the site spec; it is
 * kept in chat history with the tool input, like every tool input.
 * Every call goes through the real MCP server (schema parsing, then the build_site handler).
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCanvasDoc, LOCAL, ops } from "@stash/doc";
import { describe, expect, it } from "vitest";
import { buildServer } from "../src/mcp-main";
import { UNTRUSTED_PREFIX, type ToolContext } from "../src/tools";

const MAKE = "m_" + "e".repeat(32);
const NOW = "2026-12-14T00:00:00.000Z";

const pad = (n: number) => String(n).padStart(2, "0");
const REFS_A = Array.from({ length: 10 }, (_, i) => `ref-${pad(i + 1)}`);
const STILLS = Array.from({ length: 18 }, (_, i) => `still-${pad(i + 1)}`);
const REFS_B = Array.from({ length: 10 }, (_, i) => `ref-${pad(i + 11)}`);
/** 38 distinct selected visual items: 10 references, an ordered run of 18 stills, 10 more references (last selected: ref-20). */
const SELECTED = [...REFS_A, ...STILLS, ...REFS_B];

type Call = { method: string; path: string; body: unknown };

function makeCtx(selected: readonly string[], kinds: Record<string, string> = {}, gone: readonly string[] = []): { ctx: ToolContext; calls: Call[] } {
  const doc = createCanvasDoc();
  const nodeIds = selected.map((itemId, i) =>
    ops.placeItem(doc, { itemId, itemKind: "image", x: i * 100, y: 0, width: 80, height: 80, cache: { title: `Ref ${i + 1}`, cover: null, width: 80, height: 80 } }, LOCAL),
  );
  const calls: Call[] = [];
  const page = { path: "index", title: "Home", file: "index.html" };
  const version = { rev: 1, kind: "build", createdAt: NOW, note: "Built 1 page", pages: [page], bytes: 10, fromRev: null, warnings: [], source: "spec" };
  const ctx: ToolContext = {
    config: {
      api: "http://127.0.0.1:1/api",
      sync: "ws://127.0.0.1:1",
      agentName: "chat.c_test",
      scope: { type: "canvas", canvasId: "test-canvas" },
      context: { surface: "canvas", selectedNodeIds: nodeIds, itemIds: [...selected] },
      runId: "r_0123456789abcdef0123456789abcdef",
      allowGeneration: false,
      maxGenerations: 0,
      maxRemovals: 10,
      mode: "open",
    },
    api: async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ method, path, body });
      if (path.startsWith("/items/")) {
        const id = decodeURIComponent(path.slice(7));
        if (gone.includes(id)) return Response.json({ error: "not found" }, { status: 404 });
        return Response.json({ item: { id, kind: kinds[id] ?? "image", title: id, tags: [], colors: ["#112233", "#ddeeff"] } });
      }
      if (method === "POST" && path === "/makes") {
        return Response.json({ make: { id: MAKE, canvasId: "test-canvas", frameId: body.frameId, makeType: "site", title: "Sample Site", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: NOW, updatedAt: NOW } }, { status: 201 });
      }
      if (method === "POST" && path === `/makes/${MAKE}/site/build`) {
        return Response.json({ state: { makeId: MAKE, title: "Sample Site", canvasId: "test-canvas", frameId: "f", rev: 1, pages: [page], versions: [version], spec: body.spec, lastExport: null }, version });
      }
      if (method === "GET" && path.startsWith(`/makes/${MAKE}/site`)) {
        return Response.json({ makeId: MAKE, rev: 1, title: "Sample Site", pages: [{ path: "index", title: "Home", sections: [] }], fragments: [], theme: { palette: [], fonts: [], colors: [], named: [] } });
      }
      return Response.json({ error: "unexpected" }, { status: 500 });
    },
    canvas: doc,
    budget: { generations: 0, removals: 0 },
  };
  return { ctx, calls };
}

const pages = [
  {
    path: "index",
    title: "Home",
    sections: [
      { key: "hero", name: "Hero", html: "<section><h1>Title</h1></section>" },
      { key: "work", name: "Work", html: "<section><p>Work</p></section>" },
      { key: "contact", name: "Contact", html: "<section><p>Contact</p></section>" },
    ],
  },
];

function args(refs: unknown[], palette: Record<string, unknown> = { source: "derived", from: STILLS[0] }) {
  return {
    title: "Sample Site",
    pages,
    direction: {
      refs,
      palette,
      typePair: { display: "Inter", body: "Inter" },
      spacing: "regular",
      sections: [
        { key: "hero", pattern: "full-bleed hero" },
        { key: "work", pattern: "editorial grid" },
        { key: "contact", pattern: "split footer" },
      ],
    },
  };
}

/** Ordinary entries for every reference (every third one skipped) plus one sequence entry for the stills. */
function entries(sequence: readonly string[] = STILLS, extra: unknown[] = []): unknown[] {
  const plain = [...REFS_A, ...REFS_B].map((itemId, i) => (i % 3 === 2 ? { itemId, skip: "kept for a later riff" } : { itemId, takes: ["mood"] }));
  return [...plain.slice(0, 10), { itemId: sequence[0], sequence: [...sequence], takes: ["imagery", "palette"] }, ...plain.slice(10), ...extra];
}

async function call(ctx: ToolContext, a: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const server = buildServer(ctx);
  const client = new Client({ name: "test", version: "0" });
  const [x, y] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(x), client.connect(y)]);
  try {
    const res = (await client.callTool({ name: "build_site", arguments: a })) as { isError?: boolean; content: { type: string; text?: string }[] };
    return { isError: res.isError === true, text: res.content.map((c) => c.text ?? "").join("\n") };
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

function expectNothingSpent(ctx: ToolContext, calls: Call[]) {
  expect(ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
  expect(ctx.budget.maker?.nodes ?? 0).toBe(0);
  expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
}

describe("M15 ask 5: an ordered run of stills is one direction entry", () => {
  it("builds one revision from 21 entries that account for all 38 selected ids, the last one included", async () => {
    const { ctx, calls } = makeCtx(SELECTED);
    const refs = entries();
    expect(refs).toHaveLength(21);
    const res = await call(ctx, args(refs));
    expect(res.isError, res.text).toBe(false);
    const out = JSON.parse(res.text.slice(UNTRUSTED_PREFIX.length + 1));
    expect(out.rev).toBe(1);
    expect(out.direction.refs).toHaveLength(21);
    const accounted = out.direction.refs.flatMap((r: { itemId: string; sequence?: string[] }) => r.sequence ?? [r.itemId]);
    expect(new Set(accounted).size).toBe(38);
    expect(new Set(accounted)).toEqual(new Set(SELECTED));
    expect(accounted).toContain(SELECTED.at(-1));
    expect(calls.filter((c) => c.method === "POST" && c.path.endsWith("/site/build"))).toHaveLength(1);
    expect(ctx.budget.maker?.siteBuilds).toBe(1);
  });

  it("sends the same build body as an all-ordinary direction: the sequence is not stored in the site spec", async () => {
    const seq = makeCtx(SELECTED);
    expect((await call(seq.ctx, args(entries()))).isError).toBe(false);
    const flat = makeCtx(SELECTED);
    const plain = SELECTED.map((itemId, i) => (i === 10 ? { itemId, takes: ["imagery", "palette"] } : { itemId, takes: ["mood"] }));
    expect((await call(flat.ctx, args(plain, { source: "derived", from: SELECTED[10] }))).isError).toBe(false);
    const body = (calls: Call[]) => calls.find((c) => c.method === "POST" && c.path.endsWith("/site/build"))!.body;
    expect(body(seq.calls)).toEqual(body(flat.calls));
    expect(JSON.stringify(body(seq.calls))).not.toMatch(/sequence|direction/);
    expect(Object.keys((body(seq.calls) as { spec: object }).spec).sort()).toEqual(["fontItemIds", "lang", "mode", "pages", "palette", "title"]);
  });

  it("a skipped sequence counts once and skips every member", async () => {
    const { ctx } = makeCtx(SELECTED);
    const refs = entries().map((r) => ((r as { sequence?: unknown }).sequence ? { itemId: STILLS[0], sequence: STILLS, skip: "too close to each other" } : r));
    const res = await call(ctx, args(refs, { source: "default" }));
    expect(res.isError, res.text).toBe(false);
    expect(JSON.parse(res.text.slice(UNTRUSTED_PREFIX.length + 1)).rev).toBe(1);
  });

  it("refuses a duplicate member (twice in the run, and also an entry of its own) with nothing spent", async () => {
    const { ctx, calls } = makeCtx(SELECTED);
    const run = [...STILLS.slice(0, 5), STILLS[3]!, ...STILLS.slice(5)];
    const res = await call(ctx, args(entries(run, [{ itemId: STILLS[7], takes: ["layout"] }])));
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/more than once/);
    expect(res.text).toContain(STILLS[3]);
    expect(res.text).toContain(STILLS[7]);
    expect(res.text).toMatch(/Nothing was built/);
    expectNothingSpent(ctx, calls);
  });

  it("refuses a run that leaves out a selected still with nothing spent", async () => {
    const { ctx, calls } = makeCtx(SELECTED);
    const res = await call(ctx, args(entries(STILLS.slice(0, 17))));
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/leaves out/);
    expect(res.text).toContain(STILLS[17]);
    expectNothingSpent(ctx, calls);
  });

  it("refuses an unselected substitute in the run, naming it and the still it replaced", async () => {
    const { ctx, calls } = makeCtx(SELECTED);
    const res = await call(ctx, args(entries([...STILLS.slice(0, 17), "still-99"])));
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/still-99[^.]*not in the selection/);
    expect(res.text).toMatch(/leaves out[^.]*still-18/);
    expectNothingSpent(ctx, calls);
  });

  it("refuses a member that is not an image (a selected video, a selected item that is gone)", async () => {
    const { ctx, calls } = makeCtx([...SELECTED, "clip-01", "still-gone"], { "clip-01": "video" }, ["still-gone"]);
    const res = await call(ctx, args(entries([...STILLS, "clip-01", "still-gone"])));
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/not a still image/);
    expect(res.text).toContain("clip-01");
    expect(res.text).toContain("still-gone");
    expectNothingSpent(ctx, calls);
  });

  it("names every problem at once: duplicate, missing, unselected, non-image, representative not first, palette.from a non-first member", async () => {
    const { ctx, calls } = makeCtx([...SELECTED, "clip-01"], { "clip-01": "video" });
    const run = [STILLS[1]!, STILLS[0]!, STILLS[1]!, ...STILLS.slice(2, 16), "still-99", "clip-01"];
    const refs = entries(run).map((r) => ((r as { sequence?: unknown }).sequence ? { ...(r as object), itemId: STILLS[0] } : r));
    const res = await call(ctx, args(refs, { source: "derived", from: STILLS[1] }));
    expect(res.isError).toBe(true);
    for (const token of [/more than once/, /leaves out[^.]*still-17/, /still-99[^.]*not in the selection/, /clip-01[^.]*not a still image/, /sequence must start with its itemId/, /palette\.from/]) {
      expect(res.text).toMatch(token);
    }
    expectNothingSpent(ctx, calls);
  });

  it("an entry's itemId counts even when its sequence leaves it out: duplicate and unselected are both named", async () => {
    const { ctx, calls } = makeCtx(["sa", "sb", "sc", "sd"]);
    const refs = [
      { itemId: "x-1", sequence: ["sa", "sb"], takes: ["mood"] },
      { itemId: "x-1", sequence: ["sc", "sd"], takes: ["mood"] },
    ];
    const res = await call(ctx, args(refs, { source: "default" }));
    expect(res.isError).toBe(true);
    expect(res.text.match(/sequence must start with its itemId/g)).toHaveLength(2);
    expect(res.text).toMatch(/names x-1 more than once/);
    expect(res.text).toMatch(/names x-1, not in the selection/);
    expectNothingSpent(ctx, calls);
  });

  it("the input schema refuses a sequence over 200 ids before the handler reads anything", async () => {
    const run = Array.from({ length: 201 }, (_, i) => `still-${i + 1}`);
    const { ctx, calls } = makeCtx(run);
    const res = await call(ctx, args([{ itemId: run[0], sequence: run, takes: ["mood"] }], { source: "default" }));
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/^MCP error -32602: Input validation error/);
    expect(calls).toEqual([]);
    const ok = makeCtx(run.slice(0, 200));
    const fine = await call(ok.ctx, args([{ itemId: run[0], sequence: run.slice(0, 200), takes: ["mood"] }], { source: "default" }));
    expect(fine.isError, fine.text).toBe(false);
  });

  it("says it in build_site's description as MCP lists it, within the 4,000-char cap", async () => {
    const { ctx } = makeCtx([]);
    const server = buildServer(ctx);
    const client = new Client({ name: "test", version: "0" });
    const [x, y] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(x), client.connect(y)]);
    try {
      const tool = (await client.listTools()).tools.find((t) => t.name === "build_site")!;
      const text = tool.description ?? "";
      expect(text).toMatch(/ordered frames from one video/);
      expect(text).toMatch(/sequence/);
      expect(text).toMatch(/only the first[^.;]*palette\.from/);
      expect(text).toMatch(/at most 200/);
      expect(text.length).toBeLessThanOrEqual(4000);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});

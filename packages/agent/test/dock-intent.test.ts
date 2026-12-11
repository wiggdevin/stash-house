/**
 * Dock intent (brief 2026-12-08), agent tool side:
 * - decision 5: build_site lists each scroll attribute's allowed values up front, and a refused input names the field
 *   and the allowed values;
 * - decision 2: a mock generation result says it is a placeholder, so the agent says so in chat.
 */
import { createCanvasDoc, createFrame, getFrame, listFrames, setFrameMake } from "@stash/doc";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config";
import { buildServer } from "../src/mcp-main";
import { handlers as SITE, siteModeOf } from "../src/maker/site";
import { TOOL_DESCRIPTIONS, TOOL_HANDLERS as H, type ToolContext } from "../src/tools";

const JOB = "g_" + "a".repeat(32);
const ITEM = "u_" + "b".repeat(32);
const base = {
  STASH_API: "http://127.0.0.1:5346/api",
  STASH_SYNC: "ws://127.0.0.1:5347",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [], itemIds: [] }),
  STASH_AGENT_RUN: "r_" + "c".repeat(32),
};

function ctxWith(provider: string, settings: Record<string, string> = {}): ToolContext {
  const job = { id: JOB, status: "success", mode: "generate", provider, model: `${provider}-image-1`, credits: 1, itemId: ITEM, nodeId: "n1", errorCode: null };
  const routes: Record<string, () => [number, unknown]> = {
    "POST /generate/estimate": () => [200, { estimate: { provider, credits: 1, allowed: true, spentToday: 0, dailyCap: 20 } }],
    "POST /generate": () => [202, { job }],
    [`GET /generate/${JOB}`]: () => [200, { job }],
  };
  return {
    config: readConfig({ ...base, STASH_AGENT_ALLOW_GENERATE: "1", ...settings }),
    canvas: createCanvasDoc(),
    budget: { generations: 0, removals: 0 },
    jobs: new Set(),
    async api(path, init) {
      const r = routes[`${init?.method ?? "GET"} ${path.split("?")[0]}`];
      if (!r) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      const [status, body] = r();
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    },
  };
}

describe("build_site lists the allowed scroll values up front (decision 5)", () => {
  const d = TOOL_DESCRIPTIONS.build_site;
  it("names the value rule of every effect a real run lost", () => {
    expect(d).toMatch(/data-sc-count="from to"/);
    expect(d).toMatch(/data-sc-count-ms=0\.\.10000/);
    expect(d).toMatch(/data-sc-stagger="60"> \(0\.\.2000 ms, no unit\)/);
    expect(d).toMatch(/data-sc-cue/);
  });
  it("uses the runtime's real grammar (audit F3)", () => {
    // scrollcraft.js fires a stagger only on an element that also has data-sc-in; its children need nothing.
    expect(d).toMatch(/data-sc-in data-sc-stagger=/);
    expect(d).not.toMatch(/data-sc-in on each child/);
    expect(d).toMatch(/data-sc-cue="from \[to \[rampIn \[rampOut\]\]\]"/);
    expect(d).toMatch(/data-sc-reveal-at="from to"/);
    expect(d).toMatch(/data-sc-count-at="from to"/);
    expect(d).toMatch(/"0 3,500"/);
    expect(d).not.toMatch(/no delay attribute/i);
  });
  it("says plainly that a ticker is not supported", () => {
    expect(d).toMatch(/no ticker or marquee \(no looping animation\)/i);
  });
  it("tells the agent to fix and retry once when the result has warnings", () => {
    expect(d).toMatch(/retry once/i);
  });
});

describe("a refused build_site input is repairable (decision 5)", () => {
  it("returns the field name and the allowed values", async () => {
    const server = buildServer(ctxWith("mock", { STASH_AGENT_TOOLS: "build_site" }));
    const client = new Client({ name: "test", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const res = (await client.callTool({
      name: "build_site",
      arguments: { title: "Coffee", mode: "scrolling", pages: [{ path: "index", title: "Home", sections: [{ name: "Hero", html: "<section><h1>Hi</h1></section>" }] }] },
    })) as { isError?: boolean; content: { text: string }[] };
    expect(res.isError).toBe(true);
    const text = res.content[0]!.text;
    expect(text).toMatch(/mode/);
    expect(text).toMatch(/static/);
    expect(text).toMatch(/scroll/);
    await client.close();
  });
});

describe("a tool's unexpected failure does not reach the chat raw (Neon review WARN 2)", () => {
  async function call(ctx: ToolContext) {
    const server = buildServer(ctx);
    const client = new Client({ name: "test", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const res = (await client.callTool({ name: "get_generation", arguments: { jobId: JOB } })) as { isError?: boolean; content: { text: string }[] };
    await client.close();
    return res;
  }
  it("a plain Error becomes 'tool failed'", async () => {
    const ctx = ctxWith("mock");
    ctx.ready = async () => {
      throw new Error("ENOENT: /Users/someone/agent-work/run/secret.json");
    };
    const res = await call(ctx);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toBe("tool failed");
  });
  it("a ToolError keeps its message", async () => {
    const ctx = ctxWith("mock");
    const res = await call(ctx); // the job is not this run's: a ToolError
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).not.toBe("tool failed");
  });
});

describe("a mock generation says it is a placeholder (decision 2)", () => {
  it("generate_image with the mock provider carries a placeholder note", async () => {
    const out = (await H.generate_image(ctxWith("mock"), { prompt: "a red chair" })) as { job: unknown; placeholder?: boolean; note?: string };
    expect(out.placeholder).toBe(true);
    expect(out.note).toMatch(/placeholder/i);
    expect(out.note).toMatch(/not a real image/i);
  });
  it("get_generation for a mock job carries the same note", async () => {
    const ctx = ctxWith("mock");
    ctx.jobs!.add(JOB);
    const out = (await H.get_generation(ctx, { jobId: JOB })) as { placeholder?: boolean };
    expect(out.placeholder).toBe(true);
  });
  it("a real provider's result has no placeholder note", async () => {
    const ctx = ctxWith("higgsfield");
    ctx.jobs!.add(JOB);
    const out = (await H.get_generation(ctx, { jobId: JOB })) as { placeholder?: boolean };
    expect(out.placeholder).toBeUndefined();
  });
});

describe("a failed build_site leaves nothing behind (decision 5, audit F3)", () => {
  const MAKE = "m_" + "d".repeat(32);
  const NOW = "2026-12-07T00:00:00.000Z";
  const make = (frameId: string) => ({ id: MAKE, canvasId: "main", frameId, makeType: "site", title: "Drop", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: NOW, updatedAt: NOW });
  const draft = (frameId: string) => ({ makeId: MAKE, title: "Drop", canvasId: "main", frameId, rev: 0, pages: [], versions: [], spec: null, lastExport: null });
  // Longer than the old 300-character cut, with the fix at the end.
  const LONG = `section "Hero": ${"x".repeat(320)} END: data-sc-stagger needs data-sc-in`;
  const pages = [{ path: "index", title: "Home", sections: [{ html: "<section><h1>Hi</h1></section>" }] }];
  type Call = { method: string; path: string };
  function siteCtx(routes: Record<string, () => [number, unknown]>, selected: string[] = [], doc = createCanvasDoc()) {
    const calls: Call[] = [];
    const ctx: ToolContext = {
      config: readConfig({ ...base, STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: selected, itemIds: [] }) }),
      canvas: doc,
      budget: { generations: 0, removals: 0 },
      async api(path, init) {
        const c = { method: init?.method ?? "GET", path };
        calls.push(c);
        const r = routes[`${c.method} ${path}`];
        if (!r) return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
        const [status, body] = r();
        return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      },
    };
    return { ctx, calls, doc };
  }

  it("a refused first build removes the frame and make it created, gives the build back, and keeps the whole error", async () => {
    const { ctx, calls, doc } = siteCtx({
      "POST /makes": () => [201, { make: make("f") }],
      [`POST /makes/${MAKE}/site/build`]: () => [422, { error: LONG }],
      // B2: the delete runs only after a read shows the draft is still untouched (rev 0).
      [`GET /makes/${MAKE}/site`]: () => [200, draft("f")],
      [`DELETE /makes/${MAKE}`]: () => [200, { ok: true }],
    });
    const err = await SITE.build_site(ctx, { title: "Drop", pages } as never).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("END: data-sc-stagger needs data-sc-in");
    expect(listFrames(doc)).toEqual([]);
    expect(calls).toContainEqual({ method: "DELETE", path: `/makes/${MAKE}` });
    expect(ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
  });

  it("a refused build into an existing frame keeps the frame and its make, and gives the build back", async () => {
    const doc = createCanvasDoc();
    const site = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, "local-user");
    setFrameMake(doc, site, MAKE, "local-user");
    const state = { makeId: MAKE, title: "Drop", canvasId: "main", frameId: site, rev: 1, pages: [], versions: [], spec: null, lastExport: null };
    const { ctx, calls } = siteCtx(
      { [`GET /makes/${MAKE}/site`]: () => [200, state], [`POST /makes/${MAKE}/site/build`]: () => [422, { error: LONG }] },
      [site],
      doc,
    );
    await expect(SITE.build_site(ctx, { frameId: site, title: "Drop", pages } as never)).rejects.toThrow(/END: data-sc-stagger/);
    expect(getFrame(doc, site)?.makeId).toBe(MAKE);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
  });

  // Review WARN 1: rollback for every path, not only the single-call 422.
  it("a failed POST /makes removes the frame it created, flushes the doc, and gives back the build and the node", async () => {
    const { ctx, doc } = siteCtx({ "POST /makes": () => [500, { error: "db down" }] });
    let flushes = 0;
    ctx.flush = async () => void flushes++;
    await expect(SITE.build_site(ctx, { title: "Drop", pages } as never)).rejects.toThrow(/db down/);
    expect(listFrames(doc)).toEqual([]);
    expect(flushes).toBeGreaterThan(0);
    expect(ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
    expect(ctx.budget.maker?.nodes ?? 0).toBe(0);
  });

  it("a refused first build rolled back from a new frame also gives back the node", async () => {
    const { ctx } = siteCtx({
      "POST /makes": () => [201, { make: make("f") }],
      [`POST /makes/${MAKE}/site/build`]: () => [422, { error: LONG }],
      [`DELETE /makes/${MAKE}`]: () => [200, { ok: true }],
    });
    await expect(SITE.build_site(ctx, { title: "Drop", pages } as never)).rejects.toThrow(/END/);
    expect(ctx.budget.maker?.nodes ?? 0).toBe(0);
  });

  it("create_frame then build_site(frameId): a refused first build deletes the new make and leaves the frame unlinked", async () => {
    const doc = createCanvasDoc();
    const site = createFrame(doc, { makeType: "site", presetId: "site-phone", x: 0, y: 0 }, "agent:chat");
    const { ctx, calls } = siteCtx(
      {
        "POST /makes": () => [201, { make: make(site) }],
        [`POST /makes/${MAKE}/site/build`]: () => [422, { error: LONG }],
        [`GET /makes/${MAKE}/site`]: () => [200, draft(site)],
        [`DELETE /makes/${MAKE}`]: () => [200, { ok: true }],
      },
      [],
      doc,
    );
    await expect(SITE.build_site(ctx, { frameId: site, title: "Drop", pages } as never)).rejects.toThrow(/END/);
    expect(calls).toContainEqual({ method: "DELETE", path: `/makes/${MAKE}` });
    expect(getFrame(doc, site)).toBeTruthy();
    expect(getFrame(doc, site)?.makeId ?? null).toBeNull();
    expect(ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
  });

  it("a transport fault on the build keeps the new make, links the frame, and never deletes", async () => {
    const { ctx, calls, doc } = siteCtx({
      "POST /makes": () => [201, { make: make("f") }],
      [`POST /makes/${MAKE}/site/build`]: () => {
        throw new Error("socket hang up");
      },
      [`DELETE /makes/${MAKE}`]: () => [200, { ok: true }],
    });
    await expect(SITE.build_site(ctx, { title: "Drop", pages } as never)).rejects.toThrow(/not reachable/);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    const frames = listFrames(doc);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.makeId).toBe(MAKE);
  });

  it("an unreadable build answer keeps the new make and frame too (the rev may exist)", async () => {
    const { ctx, calls, doc } = siteCtx({
      "POST /makes": () => [201, { make: make("f") }],
      [`POST /makes/${MAKE}/site/build`]: () => [200, { surprise: true }],
      [`DELETE /makes/${MAKE}`]: () => [200, { ok: true }],
    });
    await expect(SITE.build_site(ctx, { title: "Drop", pages } as never)).rejects.toThrow(/cannot read/);
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(listFrames(doc)[0]?.makeId).toBe(MAKE);
  });

  it("an error before the build gives the build back", async () => {
    const doc = createCanvasDoc();
    const site = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, "local-user");
    setFrameMake(doc, site, MAKE, "local-user");
    const state = { makeId: MAKE, title: "Drop", canvasId: "other", frameId: site, rev: 1, pages: [], versions: [], spec: null, lastExport: null };
    const { ctx } = siteCtx({ [`GET /makes/${MAKE}/site`]: () => [200, state] }, [site], doc);
    await expect(SITE.build_site(ctx, { frameId: site, title: "Drop", pages } as never)).rejects.toThrow(/does not belong/);
    expect(ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
    const { ctx: ctx2 } = siteCtx({}, [], doc);
    await expect(SITE.build_site(ctx2, { frameId: site, title: "Drop", pages } as never)).rejects.toThrow();
    expect(ctx2.budget.maker?.siteBuilds ?? 0).toBe(0);
  });

  it("any data-sc-* attribute makes a scroll site when no mode is given", () => {
    for (const html of ['<ul data-sc-in data-sc-stagger="60"><li>a</li></ul>', '<p data-sc-count="0 40">40</p>', '<h1 data-sc-cue="0.2">a</h1>']) {
      expect(siteModeOf([{ sections: [{ html }] }]), html).toBe("scroll");
    }
    expect(siteModeOf([{ sections: [{ html: '<p data-sc="x" class="sc">a</p>' }] }])).toBe("static");
  });
});

describe("build_site states the skip reason limit where the model reads it (ENG-865)", () => {
  it("the skip field in the listed input schema says at most 80 characters", async () => {
    const server = buildServer(ctxWith("mock", { STASH_AGENT_TOOLS: "build_site" }));
    const client = new Client({ name: "test", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const { tools } = await client.listTools();
    await client.close();
    const input = tools.find((t) => t.name === "build_site")!.inputSchema as any;
    const skip = input.properties.direction.properties.refs.items.properties.skip;
    expect(skip.description).toBe("a reason of at most 80 characters");
    // The field limits are unchanged (the 80-character check is the schema's superRefine).
    expect(skip.maxLength).toBe(200);
  });
});

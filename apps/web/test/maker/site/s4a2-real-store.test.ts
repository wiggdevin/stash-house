// @vitest-environment node
/**
 * S4a-2 fix batch, real store: check 16 (a refused build leaves the makes table as it was) and the copy check across
 * the real build and read routes (fix B2: only opaque uses count). The registered build_site handler talks to the
 * real routes in process; only the item lookup is a fixture. No server, no model.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fixtureScope } from "../../fixture-store";
import { tempStore } from "../../agent/server/helpers";

const dir = tempStore("s4a2-real-store");
mkdirSync(join(dir, "library"));
writeFileSync(join(dir, "library", "library.json"), JSON.stringify({ version: 1, generated: "2026-12-10", boards: [], items: [] }));
process.env.STASH_DATA_HOME = join(dir, "library");
const { SITE_MAKER_TOOL_INPUTS } = await import("@stash/schema");
const { getStore, MakeStore } = await import("@stash/data");
const { createCanvasDoc, listFrames } = await import("@stash/doc");
const { TOOL_HANDLERS: T, UNTRUSTED_PREFIX } = await import("@stash/agent/tools");
const { readConfig } = await import("@stash/agent/config");
const buildRoute = await import("@/app/api/makes/[makeId]/site/build/route");
const readRoute = await import("@/app/api/makes/[makeId]/site/route");

const A = ["#FF6F59", "#254441", "#F2E8CF"];
const CANVAS = "s4a2_real";
const makes = new MakeStore(getStore(fixtureScope(CANVAS)));
const API = "http://127.0.0.1:5346/api";

function ctxOf() {
  const calls: string[] = [];
  const ctx = {
    config: readConfig({
      STASH_API: API,
      STASH_SYNC: "ws://127.0.0.1:5347",
      STASH_AGENT_NAME: "chat",
      STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: CANVAS }),
      STASH_AGENT_RUN: "r_" + "c".repeat(32),
      STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [], itemIds: ["it_a"] }),
    }),
    canvas: createCanvasDoc(),
    budget: { generations: 0, removals: 0 } as { generations: number; removals: number; maker?: Record<string, number> },
    async api(path: string, init?: RequestInit) {
      const method = init?.method ?? "GET";
      calls.push(`${method} ${path}`);
      if (path === "/items/it_a") return Response.json({ item: { id: "it_a", kind: "image", colors: A } });
      if (path === "/makes") return Response.json({ make: makes.ensure(JSON.parse(String(init?.body))) }, { status: 201 });
      const m = /^\/makes\/([^/?]+)\/site(\/build)?(?:\?.*)?$/.exec(path);
      if (!m) throw new Error(`unexpected ${path}`);
      const request = new Request(API + path, { method, headers: { host: "127.0.0.1:5346", ...(init?.headers as Record<string, string>) }, ...(init?.body ? { body: init.body } : {}) });
      const rctx = { params: Promise.resolve({ makeId: m[1]! }) };
      return method === "POST" ? buildRoute.POST(request, rctx) : readRoute.GET(request, rctx);
    },
  };
  return { ctx, calls };
}
const direction = { refs: [{ itemId: "it_a", takes: ["palette"] }], palette: { source: "derived", from: "it_a" }, typePair: { display: "Fraunces", body: "Inter" }, spacing: "regular", sections: [{ key: "hero", pattern: "split" }] };
const arg = (html: string, withDirection = true) =>
  SITE_MAKER_TOOL_INPUTS.build_site.parse({ title: "S", pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html }] }], ...(withDirection ? { direction } : {}) });
const result = (s: unknown) => JSON.parse(String(s).slice(UNTRUSTED_PREFIX.length + 1));

describe("S4a-2 fix batch: real store", () => {
  it("check 16: a refused build leaves the makes table, the canvas and the budget as they were", async () => {
    const { ctx, calls } = ctxOf();
    const before = makes.list({ canvasId: CANVAS }).length;
    await expect(T.build_site(ctx as never, arg("<p>Hi</p>", false) as never)).rejects.toThrow(/direction is required/);
    expect(makes.list({ canvasId: CANVAS })).toHaveLength(before);
    expect(listFrames(ctx.canvas)).toHaveLength(0);
    expect(ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
    expect(calls).toEqual(["GET /items/it_a"]);
  });

  it("copy check, real build and read: all translucent is quiet, mixed counts only opaque uses, a full opaque copy warns", async () => {
    const cases: [string, string[]][] = [
      [`<section class="bg-[#FF6F5980] text-[#25444180] border-[#F2E8CF]/50"><h2>Hi</h2></section>`, []],
      [
        `<section class="bg-[#FF6F59]/50 border-[#254441]/50"><h2 class="text-[#FF6F59]">Hi</h2><p class="text-[#F2E8CF]">x</p></section>`,
        ["palette closely matches reference it_a (#ff6f59, #f2e8cf); derive it unless the person asked for the exact colours"],
      ],
      [
        `<section class="bg-[#FF6F59] text-[#254441] border-[#F2E8CF]"><h2>Hi</h2></section>`,
        ["palette closely matches reference it_a (#ff6f59, #254441, #f2e8cf); derive it unless the person asked for the exact colours"],
      ],
    ];
    for (const [html, warnings] of cases) {
      const { ctx } = ctxOf();
      const out = result(await T.build_site(ctx as never, arg(html) as never));
      expect(out.rev).toBe(1);
      expect(out.warnings).toEqual(warnings);
    }
  });

  it("fix 2 B2, palette tokens on the real routes: all translucent is quiet, mixed counts only opaque uses, fully opaque still warns", async () => {
    const copy = (hexes: string) => [`palette closely matches reference it_a (${hexes}); derive it unless the person asked for the exact colours`];
    const cases: [string, string[]][] = [
      [`<section class="bg-p1/50 text-p2/50 border-p3/[0.4]"><h2>Hi</h2></section>`, []],
      [`<section class="bg-p1/50 text-p2/50"><h2 class="text-p1">Hi</h2><p class="border-p3">x</p></section>`, copy("#ff6f59, #f2e8cf")],
      [`<section class="bg-p1 text-p2 border-p3"><h2>Hi</h2></section>`, copy("#ff6f59, #254441, #f2e8cf")],
    ];
    for (const [html, warnings] of cases) {
      const { ctx } = ctxOf();
      const out = result(await T.build_site(ctx as never, { ...(arg(html) as object), palette: A } as never));
      expect(out.rev).toBe(1);
      expect(out.warnings).toEqual(warnings);
    }
  });
});

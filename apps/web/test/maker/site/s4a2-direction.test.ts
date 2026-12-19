// @vitest-environment node
import { SitePlanSchema } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { tempStore } from "../../agent/server/helpers";

tempStore("s4a2-direction");
const { buildMessage, planContext } = await import("@/maker/site/plan");
const { sitePlanLine } = await import("@/maker/site/plan-message");
const { intentRules } = await import("@/agent-server/runner");
const { TOOL_HANDLERS: T, UNTRUSTED_PREFIX } = await import("@stash/agent/tools");
const { readConfig } = await import("@stash/agent/config");
const { LOCAL, createCanvasDoc, createFrame } = await import("@stash/doc");

const MAKE = "m_" + "d".repeat(32);
const NOW = "2026-12-10T00:00:00.000Z";
const KINDS: Record<string, string> = { it_a: "image", it_b: "link", it_p: "palette", it_f: "font-family" };
const named = (message: string) => /Pass direction with refs naming each of ([^(]+) \(/.exec(message)?.[1]!.split(", ") ?? [];
const plan = (palette: boolean) => SitePlanSchema.parse({
  sections: [
    { key: "hero", type: "hero", name: "Hero", refs: [{ itemId: "it_a", role: "background" }] },
    { key: "work", type: "gallery", name: "Work", refs: [{ itemId: "it_b", role: "component" }] },
    { key: "contact", type: "cta", name: "Contact", refs: [] },
  ],
  fontItemIds: ["it_f"],
  ...(palette ? { palette: { itemId: "it_p", title: "P", hexes: ["#FF6F59", "#254441"] } } : {}),
});
const many = (n: number, palette: boolean, fonts: string[] = []) => SitePlanSchema.parse({
  sections: ["hero", "work", "contact"].map((key, s) => ({
    key, type: "hero", name: key,
    refs: Array.from({ length: n }, (_, i) => `r_${i}`).filter((_, i) => i % 3 === s).map((itemId) => ({ itemId, role: "component" })),
  })),
  fontItemIds: fonts,
  ...(palette ? { palette: { itemId: "it_p", title: "P", hexes: ["#FF6F59", "#254441"] } } : {}),
});
const required = (p: ReturnType<typeof many>) => planContext(p, "fr_1").itemIds.filter((id) => id !== "it_f");

function run(p: ReturnType<typeof plan>) {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
  const calls: string[] = [];
  const bodies: Record<string, unknown> = {};
  const ctx = {
    config: readConfig({
      STASH_API: "http://127.0.0.1:5346/api", STASH_SYNC: "ws://127.0.0.1:5347", STASH_AGENT_NAME: "chat",
      STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
      STASH_AGENT_CONTEXT: JSON.stringify(planContext(p, frameId)), STASH_AGENT_RUN: "r_" + "c".repeat(32),
    }),
    canvas: doc, budget: { generations: 0, removals: 0 },
    async api(path: string, init?: RequestInit) {
      const method = init?.method ?? "GET";
      calls.push(`${method} ${path}`);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (body) bodies[`${method} ${path}`] = body;
      const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
      const item = /^\/items\/(.+)$/.exec(path);
      if (item) return json(200, { item: { id: item[1], kind: KINDS[decodeURIComponent(item[1]!)] ?? "image", colors: [] } });
      const page = { path: "index", title: "Home", file: "index.html" };
      const version = { rev: 1, kind: "build", createdAt: NOW, note: "Built 1 page", pages: [page], bytes: 1, fromRev: null, warnings: [], source: "spec" };
      if (method === "POST" && path === "/makes") return json(201, { make: { id: MAKE, canvasId: "main", frameId: body.frameId, makeType: "site", title: "S", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: NOW, updatedAt: NOW } });
      if (method === "POST" && path.endsWith("/site/build")) return json(200, { state: { makeId: MAKE, title: "S", canvasId: "main", frameId, rev: 1, pages: [page], versions: [version], spec: null, lastExport: null }, version });
      return json(404, { error: "not found" });
    },
  };
  return { ctx, frameId, calls, bodies };
}

const input = (frameId: string, refs: string[], given: boolean) => ({
  frameId, title: "S",
  pages: [{ path: "index", title: "Home", sections: ["hero", "work", "contact"].map((key) => ({ key, name: key, html: "<p>x</p>" })) }],
  ...(given ? { palette: ["#FF6F59", "#254441"] } : {}),
  direction: {
    refs: refs.map((itemId) => ({ itemId, takes: [itemId === "it_p" ? "palette" : "layout"] })),
    palette: given ? { source: "given" } : { source: "default" },
    typePair: { display: "Fraunces", body: "Inter" }, spacing: "regular",
    sections: [{ key: "hero", pattern: "split" }, { key: "work", pattern: "grid" }, { key: "contact", pattern: "card" }],
  },
}) as never;

describe("S4a-2 direction coverage & palette rule", () => {
  it("asks for direction on referenced plans, passes build_site coverage, and rejects omitted refs", async () => {
    const p = plan(false);
    const msg = buildMessage(p, { frameId: "fr_1", title: "S" });
    expect(named(msg)).toEqual(["it_a", "it_b"]);
    expect(msg).not.toContain('palette.source "given"');
    expect(sitePlanLine(msg)).toBe("Build site from plan: S, 3 sections");
    const r = run(p);
    const out = String(await T.build_site(r.ctx as never, input(r.frameId, named(msg), false)));
    expect(out.startsWith(UNTRUSTED_PREFIX)).toBe(true);
    expect(JSON.parse(out.slice(UNTRUSTED_PREFIX.length + 1)).rev).toBe(1);
    expect(r.calls).toContain(`POST /makes/${MAKE}/site/build`);
    const short = run(p);
    await expect(T.build_site(short.ctx as never, input(short.frameId, ["it_a"], false))).rejects.toThrow(/leaves out the selected references it_b/);

    const wp = plan(true);
    const wmsg = buildMessage(wp, { frameId: "fr_1", title: "S" });
    expect(named(wmsg)).toEqual(["it_a", "it_b", "it_p"]);
    expect(wmsg).toContain('palette.source "given"');
    const wr = run(wp);
    const wout = JSON.parse(String(await T.build_site(wr.ctx as never, input(wr.frameId, named(wmsg), true))).slice(UNTRUSTED_PREFIX.length + 1));
    expect(wout.direction.palette).toEqual({ source: "given" });
    expect((wr.bodies[`POST /makes/${MAKE}/site/build`] as { spec: { palette: string[] } }).spec.palette).toEqual(["#FF6F59", "#254441"]);

    // No refs -> no direction; explicit palette with no item -> refs []; empty palette item excluded
    expect(buildMessage(SitePlanSchema.parse({ sections: [{ key: "hero", type: "hero", name: "Hero" }] }), { frameId: "fr_1", title: "S" })).not.toContain("direction");
    const expPal = buildMessage(SitePlanSchema.parse({ sections: [{ key: "hero", type: "hero", name: "Hero" }], palette: { itemId: null, title: "", hexes: ["#FF6F59", "#254441"] } }), { frameId: "fr_1", title: "S" });
    expect(expPal).toContain('Pass direction with refs [], palette.source "given"');
    expect(sitePlanLine(expPal)).toBe("Build site from plan: S, 1 section");
    const emptyPal = SitePlanSchema.parse({ sections: [{ key: "hero", type: "hero", name: "Hero" }], palette: { itemId: "it_p", title: "", hexes: [] } });
    expect(planContext(emptyPal, "fr_1").itemIds).toEqual([]);
    expect(buildMessage(emptyPal, { frameId: "fr_1", title: "S" })).not.toContain("direction");
  });

  it.each([21, 22, 23, 24])("names all %i refs in handler order and passes build_site", async (n) => {
    const p = many(n, false);
    const msg = buildMessage(p, { frameId: "fr_1", title: "S" });
    expect(named(msg)).toEqual(required(p));
    expect(sitePlanLine(msg)).toBe("Build site from plan: S, 3 sections");
    const r = run(p);
    expect(JSON.parse(String(await T.build_site(r.ctx as never, input(r.frameId, named(msg), false))).slice(UNTRUSTED_PREFIX.length + 1)).rev).toBe(1);
  });

  it("handles 20 refs + palette, excludes fonts, collapses legacy 20-sliced messages, and derives palette in runner rule", async () => {
    const p20 = many(20, true);
    const m20 = buildMessage(p20, { frameId: "fr_1", title: "S" });
    expect(named(m20)).toEqual(required(p20));
    expect(named(m20)).toContain("it_p");
    const r20 = run(p20);
    expect(JSON.parse(String(await T.build_site(r20.ctx as never, input(r20.frameId, named(m20), true))).slice(UNTRUSTED_PREFIX.length + 1)).rev).toBe(1);

    const p19 = many(19, true, ["it_f"]);
    expect(named(buildMessage(p19, { frameId: "fr_1", title: "S" }))).toEqual(required(p19));

    const p22 = many(22, false);
    const cur = buildMessage(p22, { frameId: "fr_1", title: "S" });
    const ids = required(p22);
    const old20 = cur.replace(". Claim only what tool results show. Say if the site was not checked.", ", and that the site was not checked.").replace(`naming each of ${ids.join(", ")}`, `naming each of ${ids.slice(0, 20).join(", ")}`);
    expect(sitePlanLine(old20)).toBe("Build site from plan: S, 3 sections");

    const rule = intentRules({ scope: { type: "canvas", canvasId: "c1" }, message: "x", context: { surface: "canvas", selectedNodeIds: [], itemIds: [] } } as never, true).find((l) => l.startsWith("A palette taken from a reference"))!;
    expect(rule.startsWith("A palette taken from a reference: derive it from get_selection items[].colors")).toBe(true);
    expect(rule).not.toMatch(/take the reference's colours/);
    expect(rule.endsWith("Never use apply_palette on a built site.")).toBe(true);
  });
});

// @vitest-environment node
/**
 * S4a-2 check 21 (planner and rule) and the planner half of check 18: the Build message asks for a direction naming
 * every referenced item, a build_site call made from it passes coverage (the registered handler against a stubbed API),
 * and the palette rule derives instead of copying. The frozen fixtures are checked in plan-message.test.ts.
 */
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
const plan = (palette: boolean) =>
  SitePlanSchema.parse({
    sections: [
      { key: "hero", type: "hero", name: "Hero", refs: [{ itemId: "it_a", role: "background" }] },
      { key: "work", type: "gallery", name: "Work", refs: [{ itemId: "it_b", role: "component" }] },
      { key: "contact", type: "cta", name: "Contact", refs: [] },
    ],
    fontItemIds: ["it_f"],
    ...(palette ? { palette: { itemId: "it_p", title: "P", hexes: ["#FF6F59", "#254441"] } } : {}),
  });

/** The ids the Build message's direction words name. */
const named = (message: string) => /Pass direction with refs naming each of ([^(]+) \(/.exec(message)?.[1]!.split(", ") ?? [];

function run(p: ReturnType<typeof plan>) {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
  const context = planContext(p, frameId);
  const calls: string[] = [];
  const bodies: Record<string, unknown> = {};
  const ctx = {
    config: readConfig({
      STASH_API: "http://127.0.0.1:5346/api",
      STASH_SYNC: "ws://127.0.0.1:5347",
      STASH_AGENT_NAME: "chat",
      STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
      STASH_AGENT_CONTEXT: JSON.stringify(context),
      STASH_AGENT_RUN: "r_" + "c".repeat(32),
    }),
    canvas: doc,
    budget: { generations: 0, removals: 0 },
    async api(path: string, init?: RequestInit) {
      const method = init?.method ?? "GET";
      calls.push(`${method} ${path}`);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (body) bodies[`${method} ${path}`] = body;
      const item = /^\/items\/(.+)$/.exec(path);
      const json = (status: number, b: unknown) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
      if (item) return json(200, { item: { id: item[1], kind: KINDS[decodeURIComponent(item[1]!)] ?? "image", colors: [] } });
      const page = { path: "index", title: "Home", file: "index.html" };
      const version = { rev: 1, kind: "build", createdAt: NOW, note: "Built 1 page", pages: [page], bytes: 1, fromRev: null, warnings: [], source: "spec" };
      const state = { makeId: MAKE, title: "S", canvasId: "main", frameId, rev: 1, pages: [page], versions: [version], spec: null, lastExport: null };
      if (method === "POST" && path === "/makes") return json(201, { make: { id: MAKE, canvasId: "main", frameId: body.frameId, makeType: "site", title: "S", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: NOW, updatedAt: NOW } });
      if (method === "POST" && path.endsWith("/site/build")) return json(200, { state, version });
      return json(404, { error: "not found" });
    },
  };
  return { ctx, frameId, calls, bodies };
}
const input = (frameId: string, refs: string[], given: boolean) =>
  ({
    frameId,
    title: "S",
    pages: [{ path: "index", title: "Home", sections: ["hero", "work", "contact"].map((key) => ({ key, name: key, html: "<p>x</p>" })) }],
    ...(given ? { palette: ["#FF6F59", "#254441"] } : {}),
    direction: {
      refs: refs.map((itemId) => ({ itemId, takes: [itemId === "it_p" ? "palette" : "layout"] })),
      palette: given ? { source: "given" } : { source: "default" },
      typePair: { display: "Fraunces", body: "Inter" },
      spacing: "regular",
      sections: [
        { key: "hero", pattern: "split" },
        { key: "work", pattern: "grid" },
        { key: "contact", pattern: "card" },
      ],
    },
  }) as never;

describe("S4a-2 check 21: planner", () => {
  it("a plan with two referenced items asks for a direction naming both; a build_site made from it passes coverage", async () => {
    const p = plan(false);
    const msg = buildMessage(p, { frameId: "fr_1", title: "S" });
    expect(msg).toContain("Pass direction with refs naming each of it_a, it_b (takes, or skip with a reason; no other item needs one), typePair, spacing and one pattern per section key.");
    expect(msg).not.toContain('palette.source "given"');
    expect(named(msg)).toEqual(["it_a", "it_b"]);
    expect(sitePlanLine(msg)).toBe("Build site from plan: S, 3 sections");
    const { ctx, frameId, calls } = run(p);
    const out = String(await T.build_site(ctx as never, input(frameId, named(msg), false)));
    expect(out.startsWith(UNTRUSTED_PREFIX)).toBe(true);
    expect(JSON.parse(out.slice(UNTRUSTED_PREFIX.length + 1)).rev).toBe(1);
    expect(calls).toContain(`POST /makes/${MAKE}/site/build`);
    // The same call naming one of the two is refused, and names the other.
    const short = run(p);
    await expect(T.build_site(short.ctx as never, input(short.frameId, ["it_a"], false))).rejects.toThrow(/leaves out the selected references it_b/);
  });

  it("a plan with a palette names its palette item and asks for palette.source \"given\"; the build passes coverage", async () => {
    const p = plan(true);
    const msg = buildMessage(p, { frameId: "fr_1", title: "S" });
    expect(msg).toContain('Pass direction with refs naming each of it_a, it_b, it_p (takes, or skip with a reason; no other item needs one), palette.source "given", typePair, spacing and one pattern per section key.');
    expect(named(msg)).toEqual(["it_a", "it_b", "it_p"]);
    expect(sitePlanLine(msg)).toBe("Build site from plan: S, 3 sections");
    const { ctx, frameId, bodies } = run(p);
    const out = JSON.parse(String(await T.build_site(ctx as never, input(frameId, named(msg), true))).slice(UNTRUSTED_PREFIX.length + 1));
    expect(out.direction.palette).toEqual({ source: "given" });
    expect(out.warnings).toEqual([]);
    // The given colours reach the build unchanged (the server stores spec.palette as the theme palette).
    expect((bodies[`POST /makes/${MAKE}/site/build`] as { spec: { palette: string[] } }).spec.palette).toEqual(["#FF6F59", "#254441"]);
  });

  it("a plan with no references asks for no direction", () => {
    const p = SitePlanSchema.parse({ sections: [{ key: "hero", type: "hero", name: "Hero" }] });
    const msg = buildMessage(p, { frameId: "fr_1", title: "S" });
    expect(msg).not.toContain("direction");
    expect(sitePlanLine(msg)).toBe("Build site from plan: S, 1 section");
  });
});

describe("S4a-2 fix B1 and NIT 1: the planner names every visual reference in the handler's order", () => {
  const many = (n: number, palette: boolean, fonts: string[] = []) =>
    SitePlanSchema.parse({
      sections: ["hero", "work", "contact"].map((key, s) => ({ key, type: "hero", name: key, refs: Array.from({ length: n }, (_, i) => `r_${i}`).filter((_, i) => i % 3 === s).map((itemId) => ({ itemId, role: "component" })) })),
      fontItemIds: fonts,
      ...(palette ? { palette: { itemId: "it_p", title: "P", hexes: ["#FF6F59", "#254441"] } } : {}),
    });
  /** What the handler requires: every selected visual id, minus the font items (their kind is font-family). */
  const required = (p: ReturnType<typeof many>) => planContext(p, "fr_1").itemIds.filter((id) => id !== "it_f");

  it.each([21, 22, 23, 24])("%i section references: the message names all %i in the handler's order, parses back, and its direction passes", async (n) => {
    const p = many(n, false);
    const msg = buildMessage(p, { frameId: "fr_1", title: "S" });
    expect(named(msg)).toEqual(required(p));
    expect(named(msg)).toHaveLength(n);
    expect(msg).toContain("(takes, or skip with a reason; no other item needs one)");
    expect(sitePlanLine(msg)).toBe("Build site from plan: S, 3 sections");
    const { ctx, frameId } = run(p);
    expect(JSON.parse(String(await T.build_site(ctx as never, input(frameId, named(msg), false))).slice(UNTRUSTED_PREFIX.length + 1)).rev).toBe(1);
  });

  it("20 section references and a palette item: all 21 (including the palette item) are named and the build passes", async () => {
    const p = many(20, true);
    const msg = buildMessage(p, { frameId: "fr_1", title: "S" });
    expect(named(msg)).toEqual(required(p));
    expect(named(msg)).toContain("it_p");
    expect(msg).toContain('palette.source "given"');
    expect(sitePlanLine(msg)).toBe("Build site from plan: S, 3 sections");
    const { ctx, frameId } = run(p);
    expect(JSON.parse(String(await T.build_site(ctx as never, input(frameId, named(msg), true))).slice(UNTRUSTED_PREFIX.length + 1)).rev).toBe(1);
  });

  it("an older stored planner message that sliced direction refs at 20 still collapses via sitePlanLine", () => {
    const p = many(22, false);
    const current = buildMessage(p, { frameId: "fr_1", title: "S" });
    const allIds = required(p);
    const old20 = current.replace(". Claim only what tool results show. Say if the site was not checked.", ", and that the site was not checked.").replace(
      `Pass direction with refs naming each of ${allIds.join(", ")}`,
      `Pass direction with refs naming each of ${allIds.slice(0, 20).join(", ")}`,
    );
    expect(old20).not.toBe(current);
    expect(sitePlanLine(old20)).toBe("Build site from plan: S, 3 sections");
  });

  it("19 section references, a palette item and a font: the palette item is named 20th, the font never", async () => {
    const p = many(19, true, ["it_f"]);
    const msg = buildMessage(p, { frameId: "fr_1", title: "S" });
    expect(named(msg)).toEqual([...Array.from({ length: 19 }, (_, i) => `r_${i}`).sort((a, b) => (+a.slice(2) % 3) - (+b.slice(2) % 3) || +a.slice(2) - +b.slice(2)), "it_p"]);
    expect(named(msg)).toEqual(required(p));
    expect(sitePlanLine(msg)).toBe("Build site from plan: S, 3 sections");
  });

  it("a palette with explicit colours and no item asks for palette.source given, and parses back", () => {
    const p = SitePlanSchema.parse({ sections: [{ key: "hero", type: "hero", name: "Hero" }], palette: { itemId: null, title: "", hexes: ["#FF6F59", "#254441"] } });
    const msg = buildMessage(p, { frameId: "fr_1", title: "S" });
    expect(msg).toContain(' Pass direction with refs [], palette.source "given", typePair, spacing and one pattern per section key.');
    expect(sitePlanLine(msg)).toBe("Build site from plan: S, 1 section");
  });

  it("a palette item with no colours is not put in the selection (the message cannot name it)", () => {
    const p = SitePlanSchema.parse({ sections: [{ key: "hero", type: "hero", name: "Hero" }], palette: { itemId: "it_p", title: "", hexes: [] } });
    expect(planContext(p, "fr_1").itemIds).toEqual([]);
    expect(buildMessage(p, { frameId: "fr_1", title: "S" })).not.toContain("direction");
  });
});

describe("S4a-2 check 21: palette rule (decision 8)", () => {
  it("the palette rule's first sentence derives instead of copying; the rest of the rule is unchanged", () => {
    const rule = intentRules({ scope: { type: "canvas", canvasId: "c1" }, message: "x", context: { surface: "canvas", selectedNodeIds: [], itemIds: [] } } as never, true).find((l) => l.startsWith("A palette taken from a reference"))!;
    expect(rule.startsWith("A palette taken from a reference: derive it from get_selection items[].colors (shift lightness or chroma), exact only when asked or from a palette, brand-guideline or design-kit item. Map every site colour that should change")).toBe(true);
    expect(rule).not.toMatch(/take the reference's colours/);
    expect(rule.endsWith("Never use apply_palette on a built site.")).toBe(true);
  });
});

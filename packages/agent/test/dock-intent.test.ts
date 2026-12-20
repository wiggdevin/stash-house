import { createCanvasDoc, createFrame, getFrame, listFrames, setFrameMake } from "@stash/doc";
import { describe, expect, it } from "vitest";
import { handlers as SITE, siteModeOf } from "../src/maker/site";
import { TOOL_DESCRIPTIONS, TOOL_HANDLERS as H } from "../src/tools";
import { callMcpTool, MAKE_D as MAKE, makeTestCtx, siteMake, siteState, withMcpClient, type RouteFn } from "./helpers";

const JOB = "g_" + "a".repeat(32);
const ITEM = "u_" + "b".repeat(32);

function genCtx(provider: string, tools?: readonly string[]) {
  const job = { id: JOB, status: "success", mode: "generate", provider, model: `${provider}-image-1`, credits: 1, itemId: ITEM, nodeId: "n1", errorCode: null };
  return makeTestCtx({
    allowGeneration: true,
    ...(tools ? { tools } : {}),
    routes: {
      "POST /generate/estimate": () => [200, { estimate: { provider, credits: 1, allowed: true, spentToday: 0, dailyCap: 20 } }],
      "POST /generate": () => [202, { job }],
      [`GET /generate/${JOB}`]: () => [200, { job }],
    },
  }).ctx;
}

describe("build_site scroll docs, schema, error sanitization & mock placeholder", () => {
  it("lists scroll rules accurately, returns repairable validation errors, and documents skip limit", async () => {
    const d = TOOL_DESCRIPTIONS.build_site;
    for (const re of [/data-sc-count="from to"/, /data-sc-count-ms=0\.\.10000/, /data-sc-stagger="60"> \(0\.\.2000 ms, no unit\)/, /data-sc-cue="from \[to \[rampIn \[rampOut\]\]\]"/, /data-sc-in data-sc-stagger=/, /data-sc-reveal-at="from to"/, /data-sc-count-at="from to"/, /"0 3,500"/, /no ticker or marquee \(no looping animation\)/i, /retry once/i]) {
      expect(d).toMatch(re);
    }
    expect(d).not.toMatch(/data-sc-in on each child|no delay attribute/i);

    await withMcpClient(genCtx("mock", ["build_site"]), async (client) => {
      const bad = (await client.callTool({ name: "build_site", arguments: { title: "Coffee", mode: "scrolling", pages: [{ path: "index", title: "Home", sections: [{ name: "Hero", html: "<section><h1>Hi</h1></section>" }] }] } })) as { isError?: boolean; content: { text: string }[] };
      expect(bad.isError).toBe(true);
      expect(bad.content[0]!.text).toMatch(/mode/);
      expect(bad.content[0]!.text).toMatch(/static/);
      expect(bad.content[0]!.text).toMatch(/scroll/);

      const skip = ((await client.listTools()).tools.find((t) => t.name === "build_site")!.inputSchema as any).properties.direction.properties.refs.items.properties.skip;
      expect(skip.description).toBe("a reason of at most 80 characters");
      expect(skip.maxLength).toBe(200);
    });
  });

  it("hides plain Error text as 'tool failed' while keeping ToolError messages", async () => {
    const plain = genCtx("mock");
    plain.ready = async () => { throw new Error("ENOENT: /tmp/agent-work/run/secret.json"); };
    expect(await callMcpTool(plain, "get_generation", { jobId: JOB })).toEqual({ isError: true, text: "tool failed" });
    const toolErr = await callMcpTool(genCtx("mock"), "get_generation", { jobId: JOB });
    expect(toolErr.isError).toBe(true);
    expect(toolErr.text).not.toBe("tool failed");
  });

  it("tags mock generations as placeholders and leaves real providers untagged", async () => {
    const out = (await H.generate_image(genCtx("mock"), { prompt: "a red chair" })) as { placeholder?: boolean; note?: string };
    expect(out.placeholder).toBe(true);
    expect(out.note).toMatch(/placeholder/i);
    expect(out.note).toMatch(/not a real image/i);
    const mockCtx = genCtx("mock"); mockCtx.jobs!.add(JOB);
    expect(((await H.get_generation(mockCtx, { jobId: JOB })) as { placeholder?: boolean }).placeholder).toBe(true);
    const realCtx = genCtx("higgsfield"); realCtx.jobs!.add(JOB);
    expect(((await H.get_generation(realCtx, { jobId: JOB })) as { placeholder?: boolean }).placeholder).toBeUndefined();
  });
});

describe("build_site rollback & siteModeOf", () => {
  const LONG = `section "Hero": ${"x".repeat(320)} END: data-sc-stagger needs data-sc-in`;
  const pages = [{ path: "index", title: "Home", sections: [{ html: "<section><h1>Hi</h1></section>" }] }];
  const sCtx = (routes: Record<string, RouteFn>, selected: string[] = [], doc = createCanvasDoc()) =>
    makeTestCtx({ canvas: doc, selected, routes });

  // a run's cleanup never deletes a make: the draft it made is left behind, named
  it("rolls back new frame/budgets and leaves its draft make behind on refused first build, POST /makes 500, and unlinked frameId", async () => {
    const r1 = sCtx({ "POST /makes": () => [201, { make: siteMake("f") }], [`POST /makes/${MAKE}/site/build`]: () => [422, { error: LONG }], [`GET /makes/${MAKE}/site`]: () => [200, siteState({ rev: 0 })] });
    const err = await SITE.build_site(r1.ctx, { title: "Drop", pages } as never).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("END: data-sc-stagger needs data-sc-in");
    expect((err as Error).message).toMatch(new RegExp(`Cleanup was not complete: make ${MAKE} was left behind with no frame linking it\\.$`));
    expect(listFrames(r1.ctx.canvas!)).toEqual([]);
    expect(r1.calls.filter((c) => c.method === "DELETE")).toEqual([]);
    expect(r1.ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
    expect(r1.ctx.budget.maker?.nodes ?? 0).toBe(0);

    let flushes = 0;
    const r500 = makeTestCtx({ routes: { "POST /makes": () => [500, { error: "db down" }] }, flush: async () => void flushes++ });
    await expect(SITE.build_site(r500.ctx, { title: "Drop", pages } as never)).rejects.toThrow(/db down/);
    expect(listFrames(r500.ctx.canvas!)).toEqual([]);
    expect(flushes).toBeGreaterThan(0);
    expect(r500.ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
    expect(r500.ctx.budget.maker?.nodes ?? 0).toBe(0);

    const dUn = createCanvasDoc(), site = createFrame(dUn, { makeType: "site", presetId: "site-phone", x: 0, y: 0 }, "agent:chat");
    const rUn = sCtx({ "POST /makes": () => [201, { make: siteMake(site) }], [`POST /makes/${MAKE}/site/build`]: () => [422, { error: LONG }], [`GET /makes/${MAKE}/site`]: () => [200, siteState({ frameId: site, rev: 0 })] }, [], dUn);
    await expect(SITE.build_site(rUn.ctx, { frameId: site, title: "Drop", pages } as never)).rejects.toThrow(new RegExp(`END[\\s\\S]*Cleanup was not complete: make ${MAKE} was left behind with no frame linking it\\.$`));
    expect(rUn.calls.filter((c) => c.method === "DELETE")).toEqual([]);
    expect(getFrame(dUn, site)?.makeId ?? null).toBeNull();
    expect(rUn.ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
  });

  it("keeps frame/make on existing frame 422, transport fault, unreadable reply, and refunds pre-build errors", async () => {
    const dEx = createCanvasDoc(), fEx = createFrame(dEx, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, "local-user");
    setFrameMake(dEx, fEx, MAKE, "local-user");
    const rEx = sCtx({ [`GET /makes/${MAKE}/site`]: () => [200, siteState({ frameId: fEx, rev: 1 })], [`POST /makes/${MAKE}/site/build`]: () => [422, { error: LONG }] }, [fEx], dEx);
    await expect(SITE.build_site(rEx.ctx, { frameId: fEx, title: "Drop", pages } as never)).rejects.toThrow(/END: data-sc-stagger/);
    expect(getFrame(dEx, fEx)?.makeId).toBe(MAKE);
    expect(rEx.calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(rEx.ctx.budget.maker?.siteBuilds ?? 0).toBe(0);

    const rNet = sCtx({ "POST /makes": () => [201, { make: siteMake("f") }], [`POST /makes/${MAKE}/site/build`]: () => { throw new Error("socket hang up"); }, [`DELETE /makes/${MAKE}`]: () => [200, { ok: true }] });
    await expect(SITE.build_site(rNet.ctx, { title: "Drop", pages } as never)).rejects.toThrow(/not reachable/);
    expect(rNet.calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(listFrames(rNet.ctx.canvas!)[0]?.makeId).toBe(MAKE);

    const rBad = sCtx({ "POST /makes": () => [201, { make: siteMake("f") }], [`POST /makes/${MAKE}/site/build`]: () => [200, { surprise: true }], [`DELETE /makes/${MAKE}`]: () => [200, { ok: true }] });
    await expect(SITE.build_site(rBad.ctx, { title: "Drop", pages } as never)).rejects.toThrow(/cannot read/);
    expect(rBad.calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(listFrames(rBad.ctx.canvas!)[0]?.makeId).toBe(MAKE);

    const rPre = sCtx({ [`GET /makes/${MAKE}/site`]: () => [200, siteState({ frameId: fEx, canvasId: "other", rev: 1 })] }, [fEx], dEx);
    await expect(SITE.build_site(rPre.ctx, { frameId: fEx, title: "Drop", pages } as never)).rejects.toThrow(/does not belong/);
    expect(rPre.ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
    const rNoSel = sCtx({}, [], dEx);
    await expect(SITE.build_site(rNoSel.ctx, { frameId: fEx, title: "Drop", pages } as never)).rejects.toThrow();
    expect(rNoSel.ctx.budget.maker?.siteBuilds ?? 0).toBe(0);
  });

  it("leaves a new site frame that a person linked to another make while the build was refused, and names its own draft make as left behind", async () => {
    const OTHER = "m_" + "c".repeat(32), doc = createCanvasDoc();
    let frameId = "";
    const r = sCtx({
      "POST /makes": (c) => (frameId = c.body.frameId, [201, { make: siteMake(c.body.frameId) }]),
      // the person links the frame to another make while the site is being built, and the build is refused
      [`POST /makes/${MAKE}/site/build`]: () => (setFrameMake(doc, frameId, OTHER, "local-user"), [422, { error: LONG }]),
      [`GET /makes/${MAKE}/site`]: () => [200, siteState({ frameId, rev: 0 })],
    }, [], doc);
    const err = await SITE.build_site(r.ctx, { title: "Drop", pages } as never).then(() => null, (e: Error) => e);
    expect(err?.message).toMatch(new RegExp(`END: data-sc-stagger[\\s\\S]*Cleanup was not complete: frame ${frameId} was left on the canvas: it links make ${OTHER} now; make ${MAKE} was left behind with no frame linking it\\.$`));
    expect(listFrames(doc).map((f) => [f.id, f.makeId])).toEqual([[frameId, OTHER]]);
    expect(r.calls.filter((c) => c.method === "DELETE")).toEqual([]); // its draft, which no frame links, is left behind
    expect(r.ctx.budget.maker?.nodes).toBe(1); // the frame stays on the canvas
  });

  it("siteModeOf detects data-sc-* scroll attributes", () => {
    for (const html of ['<ul data-sc-in data-sc-stagger="60"><li>a</li></ul>', '<p data-sc-count="0 40">40</p>', '<h1 data-sc-cue="0.2">a</h1>']) {
      expect(siteModeOf([{ sections: [{ html }] }]), html).toBe("scroll");
    }
    expect(siteModeOf([{ sections: [{ html: '<p data-sc="x" class="sc">a</p>' }] }])).toBe("static");
  });
});

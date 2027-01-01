import { addLayer, createCanvasDoc, createFrame, placeGenerationPlaceholder, placeItem, remove } from "@stash/doc";
import { describe, expect, it } from "vitest";
import { MAX_VIEW_CALLS, TOOL_HANDLERS as H, type ToolContext } from "../src/tools";
import { jsonRes, makeTestCtx, parseUntrusted as parse, TINY_JPEG as JPEG } from "./helpers";

const LINE_MAX = 262_144;
const ids = (n: number, p = "u_syn") => Array.from({ length: n }, (_, i) => `${p}${i + 1}`);
type Json = any;

interface Setup {
  itemIds?: string[];
  nodeItems?: string[];
  placeholders?: string[];
  layers?: { itemId: string; mediaKind: "image" | "video" }[];
  picks?: string[];
  item?: (id: string) => Json;
  viewDelay?: number;
}

function setupCtx(s: Setup) {
  const calls: { path: string; body: Json }[] = [];
  const doc = createCanvasDoc();
  const selectedNodeIds = [
    ...(s.nodeItems ?? []).map((itemId, k) => placeItem(doc, { itemId, itemKind: "image", x: k * 300, y: 0 }, "local-user")),
    ...(s.placeholders ?? []).map((itemId, k) => placeGenerationPlaceholder(doc, { itemId, jobId: `job_${k}`, name: "Generating", width: 200, height: 200, x: k * 300, y: 900 }, "agent:chat")),
  ];
  if (s.layers?.length) {
    const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Synthetic frame", x: 0, y: 3000 }, "local-user");
    for (const [k, l] of s.layers.entries())
      selectedNodeIds.push(addLayer(doc, { frameId, itemId: l.itemId, itemKind: l.mediaKind, part: null, media: { root: "store", path: `${l.itemId}/m.${l.mediaKind === "video" ? "mp4" : "png"}` }, mediaKind: l.mediaKind, x: k * 10, y: 0, width: 100, height: 100 }, "local-user"));
  }
  const { ctx } = makeTestCtx({
    canvas: doc,
    selected: selectedNodeIds,
    itemIds: s.itemIds ?? [],
    context: s.picks ? { picks: s.picks.map((itemId) => ({ itemId, role: "component" })) } : {},
    tools: ["view_items", "get_selection", "view_frame"],
    async api(path, init) {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ path, body });
      const p = path.split("?")[0]!;
      const item = /^\/items\/([^/]+)$/.exec(p);
      if (item) {
        const id = decodeURIComponent(item[1]!);
        const found = s.item ? s.item(id) : { id, kind: "image", title: `Synthetic ${id}`, tags: [], colors: [] };
        return found !== null ? jsonRes(200, { item: found }) : jsonRes(404, { error: "not found" });
      }
      if (p === "/agent/view") {
        if (s.viewDelay) await new Promise((r) => setTimeout(r, s.viewDelay));
        const list = body.items as { itemId: string; part: string | null }[];
        return jsonRes(200, {
          images: list.filter((i) => !i.part).map((i) => ({ itemId: i.itemId, part: null, title: "Synthetic", width: 10, height: 10, mimeType: "image/jpeg", data: JPEG })),
          skipped: list.filter((i) => i.part).map((i) => ({ itemId: i.itemId, part: i.part, reason: `item ${i.itemId} has no part ${i.part}` })),
        });
      }
      return jsonRes(404, { error: "not found" });
    },
  });
  return { ctx, calls, selectedNodeIds, doc };
}

const lineBytes = (s: unknown) => Buffer.byteLength(JSON.stringify(String(s)));
const viewed = (calls: { path: string; body: Json }[]) => calls.filter((c) => c.path === "/agent/view").map((c) => c.body.items.map((i: { itemId: string }) => i.itemId));
async function allPages(ctx: ToolContext) {
  const pages: Json[] = [];
  let offset: number | null = 0;
  while (offset !== null && pages.length < 100) {
    const raw = await H.get_selection(ctx, (offset ? { offset } : {}) as never);
    expect(lineBytes(raw)).toBeLessThanOrEqual(LINE_MAX);
    const page = parse(raw);
    pages.push(page);
    offset = page.nextOffset ?? null;
  }
  return pages;
}
const pageIds = (pages: Json[]) => pages.flatMap((p) => (p.items as Json[]).map((i) => i.id));

describe("the one selection", () => {
  it("combines layers, nodes, picks, excludes pending placeholders, deduplicates in source order and pages past 200", async () => {
    const cLay = setupCtx({ layers: [{ itemId: "u_layer_img", mediaKind: "image" }, { itemId: "u_layer_vid", mediaKind: "video" }] });
    const fLay = parse(await H.get_selection(cLay.ctx, {} as never));
    expect(fLay.total).toBe(2);
    expect(pageIds([fLay])).toEqual(["u_layer_img", "u_layer_vid"]);
    await H.view_items(cLay.ctx, {} as never);
    expect(viewed(cLay.calls)).toEqual([["u_layer_img", "u_layer_vid"]]);

    const cPh = setupCtx({ nodeItems: ["u_syn1"], placeholders: ["u_gen_pending"] });
    const fPh = parse(await H.get_selection(cPh.ctx, {} as never));
    expect([fPh.total, pageIds([fPh])]).toEqual([1, ["u_syn1"]]);
    expect(cPh.calls.some((c) => c.path.includes("u_gen_pending"))).toBe(false);
    await H.view_items(cPh.ctx, {} as never);
    expect(viewed(cPh.calls)).toEqual([["u_syn1"]]);

    const cPick = setupCtx({ picks: ["u_tray1", "u_tray2"] });
    expect(pageIds(await allPages(cPick.ctx))).toEqual(["u_tray1", "u_tray2"]);
    await H.view_items(cPick.ctx, {} as never);
    expect(viewed(cPick.calls)).toEqual([["u_tray1", "u_tray2"]]);

    const items200 = ids(200), p201 = await allPages(setupCtx({ itemIds: items200, nodeItems: ["u_node_extra"] }).ctx);
    expect(p201[0].total).toBe(201);
    expect(pageIds(p201)).toEqual([...items200, "u_node_extra"]);

    expect(pageIds(await allPages(setupCtx({ itemIds: ["u_a", "u_b"], nodeItems: ["u_b", "u_c"], picks: ["u_c", "u_d"], layers: [{ itemId: "u_d", mediaKind: "image" }, { itemId: "u_e", mediaKind: "image" }] }).ctx))).toEqual(["u_a", "u_b", "u_c", "u_d", "u_e"]);
    expect(pageIds(await allPages(setupCtx({ nodeItems: ["u_ready"], placeholders: ["u_ready"] }).ctx))).toEqual(["u_ready"]);

    const cPhPick = setupCtx({ placeholders: ["u_gen_pending"], picks: ["u_gen_pending", "u_ok"] });
    expect(pageIds([parse(await H.get_selection(cPhPick.ctx, {} as never))])).toEqual(["u_ok"]);
    await H.view_items(cPhPick.ctx, {} as never);
    expect(viewed(cPhPick.calls)).toEqual([["u_ok"]]);
  });
});

describe("get_selection pages fit the runner's line", () => {
  it.each([["three-byte chars", "€"], ["quotes", '"']])("20 items with 12x375 %s tags fit and keep all colours", async (_, ch) => {
    const tags = Array.from({ length: 12 }, (_, k) => `${k}`.padEnd(375, ch));
    const colors = Array.from({ length: 30 }, (_, k) => `#${k.toString(16).padStart(6, "0")}`);
    const items = ids(20);
    const pages = await allPages(setupCtx({ itemIds: items, item: (id) => ({ id, kind: "palette", title: `Synthetic ${id}`, tags, colors }) }).ctx);
    expect(pageIds(pages)).toEqual(items);
    expect(pages.flatMap((p) => p.items).every((i: Json) => i.colors.length === 30)).toBe(true);
  });

  it("schema-max escaped items fit every page; later pages omit node tree and past-end is empty", async () => {
    const ctl = (n: number, k: number) => `${k}`.padEnd(n, "\u0001");
    const items = Array.from({ length: 200 }, (_, k) => ctl(200, k));
    const pages = await allPages(setupCtx({ itemIds: items, item: (id) => ({ id, kind: "image", title: ctl(400, 1), summary: ctl(4000, 2), tags: Array.from({ length: 40 }, (_, k) => ctl(400, k)), colors: Array.from({ length: 40 }, () => ctl(100, 3)) }) }).ctx);
    expect(pageIds(pages)).toEqual(items);

    const { ctx } = setupCtx({ nodeItems: ids(25) });
    const p2 = await allPages(ctx);
    expect(p2[0].selectedNodes).toHaveLength(25);
    expect(p2[1]).not.toHaveProperty("selectedNodes");
    expect(p2[1].offset).toBe(p2[0].items.length);
    expect(parse(await H.get_selection(ctx, { offset: 400 } as never))).toMatchObject({ items: [], nextOffset: null });
  }, 30_000);
});

describe("default view_items, not-viewed notes & edge cases", () => {
  it("batches default views, tracks notViewed counts/notes/cap, and handles concurrency/abort/errors/deleted layers", async () => {
    const items14 = ids(14), c14 = setupCtx({ itemIds: items14 });
    for (let i = 0; i < 3; i++) await H.view_items(c14.ctx, {} as never);
    expect(viewed(c14.calls)).toEqual([items14.slice(0, 6), items14.slice(6, 12), items14.slice(12)]);
    await expect(H.view_items(c14.ctx, {} as never)).rejects.toThrow(/every selected item/);

    const items30 = Array.from({ length: 30 }, (_, k) => `${k}`.padEnd(200, "x")), c30 = setupCtx({ itemIds: items30 });
    let f30 = parse(await H.get_selection(c30.ctx, {} as never));
    expect(f30).toMatchObject({ notViewedCount: 30, notViewed: items30.slice(0, 24) });
    expect(f30.note).toContain("30 selected items");
    expect(f30.note).toContain("name the 24 listed in notViewed");
    expect(f30.note).toContain("6 more");
    expect(f30.note).not.toContain("name the ones you did not look at");
    await H.view_items(c30.ctx, {} as never);
    f30 = parse(await H.get_selection(c30.ctx, {} as never));
    expect(f30).toMatchObject({ notViewedCount: 24, notViewed: items30.slice(6, 30) });

    const c200 = setupCtx({ itemIds: ids(200) });
    let meta: Json = null;
    for (let k = 0; k < MAX_VIEW_CALLS; k++) meta = (await H.view_items(c200.ctx, {} as never)) as Json;
    const m = meta.meta ?? meta;
    expect(m).toMatchObject({ notViewedCount: 200 - 6 * MAX_VIEW_CALLS, viewsLeft: 0, siteViewsLeft: 0 });
    expect(m.note).toContain(`${200 - 6 * MAX_VIEW_CALLS} selected items`);
    expect(m.note).toContain("no view calls are left");

    const cPar = setupCtx({ itemIds: ids(12), viewDelay: 20 });
    await Promise.all([H.view_items(cPar.ctx, {} as never), H.view_items(cPar.ctx, {} as never)]);
    expect(viewed(cPar.calls).flat().sort()).toEqual(ids(12).sort());

    const cFail = setupCtx({ itemIds: ids(3) }), origApi = cFail.ctx.api;
    cFail.ctx.api = async () => { throw new Error("synthetic network failure"); };
    await expect(H.view_items(cFail.ctx, {} as never)).rejects.toThrow();
    cFail.ctx.api = origApi;
    await H.view_items(cFail.ctx, {} as never);
    expect(viewed(cFail.calls)).toEqual([ids(3)]);

    const cPart = setupCtx({ itemIds: ["u_ok", "u_next"] });
    expect(((await H.view_items(cPart.ctx, { items: [{ itemId: "u_ok", part: "assets[999]" }] } as never)) as Json).meta.shown).toEqual([]);
    expect(parse(await H.get_selection(cPart.ctx, {} as never)).notViewed).toEqual(["u_ok", "u_next"]);

    const cDel = setupCtx({ layers: Array.from({ length: 21 }, (_, k) => ({ itemId: `u_${k}`, mediaKind: "image" as const })) });
    expect(parse(await H.get_selection(cDel.ctx, {} as never)).nextOffset).toBe(20);
    remove(cDel.doc, [cDel.selectedNodeIds[0]!], "local-user");
    expect(pageIds([parse(await H.get_selection(cDel.ctx, { offset: 20 } as never))])).toEqual(["u_20"]);
    // a look that finds nothing left reads the selection again, and moves nothing under the next page
    cDel.ctx.budget.seen = new Set(Array.from({ length: 21 }, (_, k) => `u_${k}`));
    await expect(H.view_items(cDel.ctx, {} as never)).rejects.toThrow(/every selected item has been viewed/);
    expect(pageIds([parse(await H.get_selection(cDel.ctx, { offset: 20 } as never))])).toEqual(["u_20"]);

    const cAbort = setupCtx({ itemIds: ["u_good"], viewDelay: 10 }), stop = new AbortController();
    const pending = H.view_items({ ...cAbort.ctx, viewSignal: stop.signal }, {});
    stop.abort();
    await expect(pending).rejects.toThrow();
    expect(cAbort.ctx.budget.seen?.size ?? 0).toBe(0);
    await H.view_items(cAbort.ctx, {});
    expect(viewed(cAbort.calls)).toEqual([["u_good"], ["u_good"]]);
  });

  it("filters oversized and invalid-Unicode item ids safely out of reads and views", async () => {
    const huge = "u_" + "h".repeat(132_000);
    const cHuge = setupCtx({ nodeItems: [huge, "u_ok"] });
    const raw = await H.get_selection(cHuge.ctx, {} as never);
    expect(lineBytes(raw)).toBeLessThanOrEqual(LINE_MAX);
    expect(parse(raw)).toMatchObject({ notViewed: ["u_ok"], unreadable: { count: 1 } });
    expect(pageIds([parse(raw)])).toEqual(["u_ok"]);
    await H.view_items(cHuge.ctx, {} as never);
    expect(viewed(cHuge.calls)).toEqual([["u_ok"]]);

    const rawMiss = await H.get_selection(setupCtx({ nodeItems: ["u_" + "m".repeat(132_000)], item: () => null }).ctx, {} as never);
    expect(lineBytes(rawMiss)).toBeLessThanOrEqual(LINE_MAX);
    expect(parse(rawMiss).items).toEqual([]);

    const cLong = setupCtx({ nodeItems: ["u_" + "l".repeat(199), "u_ok"] });
    await H.view_items(cLong.ctx, {} as never);
    expect(viewed(cLong.calls)).toEqual([["u_ok"]]);
    await expect(H.view_items(cLong.ctx, {} as never)).rejects.toThrow(/1 selected item id cannot be read/);

    const cUni = setupCtx({ picks: ["u_good", "u_bad\ud800"] });
    const fUni = parse(await H.get_selection(cUni.ctx, {} as never));
    expect(pageIds([fUni])).toEqual(["u_good"]);
    expect(fUni.unreadable).toMatchObject({ count: 1 });
    expect(((await H.view_items(cUni.ctx, {})) as Json).meta.unreadable.count).toBe(1);
    await expect(H.view_items(cUni.ctx, {})).rejects.toThrow(/1 selected item id cannot be read/);
  });
});

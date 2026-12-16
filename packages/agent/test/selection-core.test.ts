/**
 * fix/agent-sight-core (2026-12-12): the canvas agent enumerates the selection. One selection: context
 * itemIds, the items behind selected item nodes, tray picks and selected image or video layers inside frames;
 * unfinished generation placeholders are not in it. get_selection pages it (every page inside the runner's
 * 262,144-byte line for any schema-valid item), view_items with no items views what is not viewed yet, and the
 * not-viewed note counts exactly with whole ids. Stubbed loopback API; synthetic ids and titles; spends nothing.
 */
import { addLayer, createCanvasDoc, createFrame, placeGenerationPlaceholder, placeItem, remove } from "@stash/doc";
import { describe, expect, it } from "vitest";
import { readConfig } from "../src/config";
import { MAX_VIEW_CALLS, TOOL_HANDLERS as H, UNTRUSTED_PREFIX, type ToolContext } from "../src/tools";

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
/** The runner stops a run on an agent output line past this many bytes (runner.ts). */
const LINE_MAX = 262_144;
const ids = (n: number, p = "u_syn") => Array.from({ length: n }, (_, i) => `${p}${i + 1}`);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

interface Setup {
  itemIds?: string[];
  nodeItems?: string[];
  placeholders?: string[];
  layers?: { itemId: string; mediaKind: "image" | "video" }[];
  picks?: string[];
  /** The item the stub API answers for an id (default: a small synthetic image); null answers 404. */
  item?: (id: string) => Json;
  /** Milliseconds the stub waits before answering /agent/view. */
  viewDelay?: number;
}

function makeCtx(s: Setup) {
  const calls: { path: string; body: Json }[] = [];
  const doc = createCanvasDoc();
  const selectedNodeIds = [
    ...(s.nodeItems ?? []).map((itemId, k) => placeItem(doc, { itemId, itemKind: "image", x: k * 300, y: 0 }, "local-user")),
    ...(s.placeholders ?? []).map((itemId, k) => placeGenerationPlaceholder(doc, { itemId, jobId: `job_${k}`, name: "Generating", width: 200, height: 200, x: k * 300, y: 900 }, "agent:chat")),
  ];
  if (s.layers?.length) {
    const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-square", name: "Synthetic frame", x: 0, y: 3000 }, "local-user");
    for (const [k, l] of s.layers.entries())
      selectedNodeIds.push(
        addLayer(doc, { frameId, itemId: l.itemId, itemKind: l.mediaKind, part: null, media: { root: "store", path: `${l.itemId}/m.${l.mediaKind === "video" ? "mp4" : "png"}` }, mediaKind: l.mediaKind, x: k * 10, y: 0, width: 100, height: 100 }, "local-user"),
      );
  }
  const context = { surface: "canvas", selectedNodeIds, itemIds: s.itemIds ?? [], ...(s.picks ? { picks: s.picks.map((itemId) => ({ itemId, role: "component" })) } : {}) };
  const ctx: ToolContext = {
    config: readConfig({
      STASH_API: "http://127.0.0.1:6240/api",
      STASH_SYNC: "ws://127.0.0.1:6241",
      STASH_AGENT_NAME: "chat",
      STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
      STASH_AGENT_CONTEXT: JSON.stringify(context),
      STASH_AGENT_RUN: "r_" + "c".repeat(32),
      STASH_AGENT_TOOLS: "view_items,get_selection,view_frame",
    }),
    canvas: doc,
    budget: { generations: 0, removals: 0, views: 0 },
    jobs: new Set(),
    async api(path, init) {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ path, body });
      const p = path.split("?")[0]!;
      const item = /^\/items\/([^/]+)$/.exec(p);
      let out: [number, unknown] = [404, { error: "not found" }];
      if (item) {
        const id = decodeURIComponent(item[1]!);
        const found = s.item ? s.item(id) : { id, kind: "image", title: `Synthetic ${id}`, tags: [], colors: [] };
        if (found !== null) out = [200, { item: found }];
      } else if (p === "/agent/view") {
        if (s.viewDelay) await new Promise((r) => setTimeout(r, s.viewDelay));
        // A named part the stub does not have is skipped, as the server skips a part it cannot resolve.
        const list = body.items as { itemId: string; part: string | null }[];
        out = [200, {
          images: list.filter((i) => !i.part).map((i) => ({ itemId: i.itemId, part: null, title: "Synthetic", width: 10, height: 10, mimeType: "image/jpeg", data: JPEG })),
          skipped: list.filter((i) => i.part).map((i) => ({ itemId: i.itemId, part: i.part, reason: `item ${i.itemId} has no part ${i.part}` })),
        }];
      }
      return new Response(JSON.stringify(out[1]), { status: out[0], headers: { "content-type": "application/json" } });
    },
  };
  return { ctx, calls, selectedNodeIds, doc };
}

const parse = (s: unknown) => JSON.parse(String(s).slice(UNTRUSTED_PREFIX.length + 1));
/** The bytes the result takes inside the agent's JSON output line: quoted once more, escapes counted. */
const lineBytes = (s: unknown) => Buffer.byteLength(JSON.stringify(String(s)));
const viewed = (calls: { path: string; body: Json }[]) => calls.filter((c) => c.path === "/agent/view").map((c) => c.body.items.map((i: { itemId: string }) => i.itemId));

/** Every page of get_selection, following nextOffset; asserts each page fits the runner's line. */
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
  it("selected image and video layers inside a frame are in the selection, get_selection and the default view", async () => {
    const { ctx, calls } = makeCtx({ layers: [{ itemId: "u_layer_img", mediaKind: "image" }, { itemId: "u_layer_vid", mediaKind: "video" }] });
    const first = parse(await H.get_selection(ctx, {} as never));
    expect(first.total).toBe(2);
    expect(pageIds([first])).toEqual(["u_layer_img", "u_layer_vid"]);
    await H.view_items(ctx, {} as never);
    expect(viewed(calls)).toEqual([["u_layer_img", "u_layer_vid"]]);
  });

  it("an unfinished generation placeholder's preallocated item id is not in the selection", async () => {
    const { ctx, calls } = makeCtx({ nodeItems: ["u_syn1"], placeholders: ["u_gen_pending"] });
    const first = parse(await H.get_selection(ctx, {} as never));
    expect(pageIds([first])).toEqual(["u_syn1"]);
    expect(first.total).toBe(1);
    expect(calls.some((c) => c.path.includes("u_gen_pending"))).toBe(false);
    await H.view_items(ctx, {} as never);
    expect(viewed(calls)).toEqual([["u_syn1"]]);
  });

  it("tray picks alone are the selection", async () => {
    const { ctx, calls } = makeCtx({ picks: ["u_tray1", "u_tray2"] });
    expect(pageIds(await allPages(ctx))).toEqual(["u_tray1", "u_tray2"]);
    await H.view_items(ctx, {} as never);
    expect(viewed(calls)).toEqual([["u_tray1", "u_tray2"]]);
  });

  it("200 item ids plus one selected node is 201 items, every one reachable through the pages", async () => {
    const items = ids(200);
    const { ctx } = makeCtx({ itemIds: items, nodeItems: ["u_node_extra"] });
    const pages = await allPages(ctx);
    expect(pages[0].total).toBe(201);
    expect(pageIds(pages)).toEqual([...items, "u_node_extra"]);
  });

  it("each source counts once, in order: item ids, selected nodes, picks, frame layers", async () => {
    const { ctx } = makeCtx({ itemIds: ["u_a", "u_b"], nodeItems: ["u_b", "u_c"], picks: ["u_c", "u_d"], layers: [{ itemId: "u_d", mediaKind: "image" }, { itemId: "u_e", mediaKind: "image" }] });
    expect(pageIds(await allPages(ctx))).toEqual(["u_a", "u_b", "u_c", "u_d", "u_e"]);
  });
});

describe("get_selection pages fit the runner's line", () => {
  it.each([
    // "€" is 3 bytes in UTF-8 and is not escaped: the 279,800-byte probe (base: 280,798 bytes on one page).
    ["three-byte characters (the 279,800-byte probe)", "€"],
    // A quote costs 4 bytes once the result is quoted inside the output line (base: 370,518 bytes on one page).
    ["quote characters", '"'],
  ])("20 items with twelve 375-character tags of %s fit, and every item and colour is reachable", async (_, ch) => {
    const tags = Array.from({ length: 12 }, (_, k) => `${k}`.padEnd(375, ch));
    const colors = Array.from({ length: 30 }, (_, k) => `#${k.toString(16).padStart(6, "0")}`);
    const items = ids(20);
    const { ctx } = makeCtx({ itemIds: items, item: (id) => ({ id, kind: "palette", title: `Synthetic ${id}`, tags, colors }) });
    const pages = await allPages(ctx);
    expect(pageIds(pages)).toEqual(items);
    expect(pages.flatMap((p) => p.items).every((i: Json) => i.colors.length === 30)).toBe(true);
  });

  it("schema-maximum ids and titles of escaped characters fit on every page, and every item is reachable", async () => {
    // A control character costs 7 bytes once the result is quoted inside the output line.
    const ctl = (n: number, k: number) => `${k}`.padEnd(n, "\u0001");
    const items = Array.from({ length: 200 }, (_, k) => ctl(200, k));
    const { ctx } = makeCtx({
      itemIds: items,
      item: (id) => ({ id, kind: "image", title: ctl(400, 1), summary: ctl(4000, 2), tags: Array.from({ length: 40 }, (_, k) => ctl(400, k)), colors: Array.from({ length: 40 }, () => ctl(100, 3)) }),
    });
    const pages = await allPages(ctx);
    expect(pageIds(pages)).toEqual(items);
  }, 30_000); // about 1.3 s alone; a loaded machine or a CI runner passed 5 s

  it("later pages leave out the node tree; a page past the end is empty", async () => {
    const { ctx } = makeCtx({ nodeItems: ids(25) });
    const pages = await allPages(ctx);
    expect(pages[0].selectedNodes).toHaveLength(25);
    expect(pages[1]).not.toHaveProperty("selectedNodes");
    expect(pages[1].offset).toBe(pages[0].items.length);
    const past = parse(await H.get_selection(ctx, { offset: 400 } as never));
    expect(past.items).toEqual([]);
    expect(past.nextOffset).toBeNull();
  });
});

describe("view_items with no items, and the not-viewed note", () => {
  it("default views continue from the first item not viewed yet", async () => {
    const items = ids(14);
    const { ctx, calls } = makeCtx({ itemIds: items });
    await H.view_items(ctx, {} as never);
    await H.view_items(ctx, {} as never);
    await H.view_items(ctx, {} as never);
    expect(viewed(calls)).toEqual([items.slice(0, 6), items.slice(6, 12), items.slice(12)]);
    await expect(H.view_items(ctx, {} as never)).rejects.toThrow(/every selected item/);
  });

  it("get_selection counts what is not viewed exactly and lists whole ids", async () => {
    const items = Array.from({ length: 30 }, (_, k) => `${k}`.padEnd(200, "x"));
    const { ctx } = makeCtx({ itemIds: items });
    let first = parse(await H.get_selection(ctx, {} as never));
    expect(first.notViewedCount).toBe(30);
    expect(first.notViewed).toEqual(items.slice(0, 24));
    expect(first.note).toContain("30 selected items");
    await H.view_items(ctx, {} as never);
    first = parse(await H.get_selection(ctx, {} as never));
    expect(first.notViewedCount).toBe(24);
    expect(first.notViewed).toEqual(items.slice(6, 30));
  });

  it("the default view says how many are left and never promises more than the run's view calls", async () => {
    const { ctx } = makeCtx({ itemIds: ids(200) });
    let meta: Json = null;
    for (let k = 0; k < MAX_VIEW_CALLS; k++) meta = (await H.view_items(ctx, {} as never)) as Json;
    const m = meta.meta ?? meta;
    expect(m.notViewedCount).toBe(200 - 6 * MAX_VIEW_CALLS);
    expect(m.note).toContain(`${200 - 6 * MAX_VIEW_CALLS} selected items`);
    expect(m.note).toContain("no view calls are left");
    expect(m).toMatchObject({ viewsLeft: 0, siteViewsLeft: 0 });
  });
});

describe("Astra review of d2da0523", () => {
  it("BLOCK 1: a 132,000-character node item id keeps get_selection inside the line and out of items and notViewed", async () => {
    const huge = "u_" + "h".repeat(132_000);
    const { ctx, calls } = makeCtx({ nodeItems: [huge, "u_ok"] });
    const raw = await H.get_selection(ctx, {} as never);
    expect(lineBytes(raw)).toBeLessThanOrEqual(LINE_MAX);
    const first = parse(raw);
    expect(pageIds([first])).toEqual(["u_ok"]);
    expect(first.notViewed).toEqual(["u_ok"]);
    expect(first.unreadable).toMatchObject({ count: 1 });
    await H.view_items(ctx, {} as never);
    expect(viewed(calls)).toEqual([["u_ok"]]);
  });

  it("BLOCK 1: the same huge id on an item the API does not find stays inside the line", async () => {
    const huge = "u_" + "m".repeat(132_000);
    const { ctx } = makeCtx({ nodeItems: [huge], item: () => null });
    const raw = await H.get_selection(ctx, {} as never);
    expect(lineBytes(raw)).toBeLessThanOrEqual(LINE_MAX);
    expect(parse(raw).items).toEqual([]);
  });

  it("BLOCK 1: a 201-character node item id never reaches /agent/view", async () => {
    const long = "u_" + "l".repeat(199);
    const { ctx, calls } = makeCtx({ nodeItems: [long, "u_ok"] });
    await H.view_items(ctx, {} as never);
    expect(viewed(calls)).toEqual([["u_ok"]]);
    await expect(H.view_items(ctx, {} as never)).rejects.toThrow(/1 selected item id cannot be read/);
  });

  it("WARN 2: two default view_items calls at once take different items", async () => {
    const items = ids(12);
    const { ctx, calls } = makeCtx({ itemIds: items, viewDelay: 20 });
    await Promise.all([H.view_items(ctx, {} as never), H.view_items(ctx, {} as never)]);
    expect(viewed(calls).flat().sort()).toEqual([...items].sort());
  });

  it("WARN 2: items reserved by a failed default view are offered again", async () => {
    const { ctx, calls } = makeCtx({ itemIds: ids(3) });
    const api = ctx.api;
    ctx.api = async () => { throw new Error("synthetic network failure"); };
    await expect(H.view_items(ctx, {} as never)).rejects.toThrow();
    ctx.api = api;
    await H.view_items(ctx, {} as never);
    expect(viewed(calls)).toEqual([ids(3)]);
  });

  it("WARN 3: a failed part lookup does not count the item as viewed", async () => {
    const { ctx } = makeCtx({ itemIds: ["u_ok", "u_next"] });
    const res = (await H.view_items(ctx, { items: [{ itemId: "u_ok", part: "assets[999]" }] } as never)) as Json;
    expect(res.meta.shown).toEqual([]);
    expect(parse(await H.get_selection(ctx, {} as never)).notViewed).toEqual(["u_ok", "u_next"]);
  });

  it("WARN 4: a layer deleted between pages does not drop a surviving selected layer", async () => {
    const layers = Array.from({ length: 21 }, (_, k) => ({ itemId: `u_${k}`, mediaKind: "image" as const }));
    const { ctx, doc, selectedNodeIds } = makeCtx({ layers });
    const one = parse(await H.get_selection(ctx, {} as never));
    expect(one.nextOffset).toBe(20);
    remove(doc, [selectedNodeIds[0]!], "local-user");
    const two = parse(await H.get_selection(ctx, { offset: 20 } as never));
    expect(pageIds([two])).toEqual(["u_20"]);
  });

  it("WARN 5: a tray pick with invalid Unicode does not fail the whole read", async () => {
    const { ctx } = makeCtx({ picks: ["u_good", "u_bad\ud800"] });
    const first = parse(await H.get_selection(ctx, {} as never));
    expect(pageIds([first])).toEqual(["u_good"]);
    expect(first.unreadable).toMatchObject({ count: 1 });
  });

  it("NIT 6: past 24 not viewed, the note asks for the listed ones and gives the rest as a count", async () => {
    const { ctx } = makeCtx({ itemIds: ids(30) });
    const first = parse(await H.get_selection(ctx, {} as never));
    expect(first.note).toContain("name the 24 listed in notViewed");
    expect(first.note).toContain("6 more");
    expect(first.note).not.toContain("name the ones you did not look at");
  });

  it("reports unreadable ids on default views, including when none can be read", async () => {
    const { ctx } = makeCtx({ picks: ["u_good", "u_bad\ud800"] });
    const result = await H.view_items(ctx, {}) as Json;
    expect(result.meta.unreadable.count).toBe(1);
    await expect(H.view_items(ctx, {})).rejects.toThrow(/1 selected item id cannot be read/);
  });

  it("keeps a selected finished item when an unfinished duplicate shares its id", async () => {
    const { ctx } = makeCtx({ nodeItems: ["u_ready"], placeholders: ["u_ready"] });
    expect(pageIds(await allPages(ctx))).toEqual(["u_ready"]);
  });

  it("a cancelled request leaves the default batch available even if the HTTP response succeeded", async () => {
    const { ctx, calls } = makeCtx({ itemIds: ["u_good"], viewDelay: 10 });
    const stop = new AbortController();
    const pending = H.view_items({ ...ctx, viewSignal: stop.signal }, {});
    stop.abort();
    await expect(pending).rejects.toThrow();
    expect(ctx.budget.seen?.size ?? 0).toBe(0);
    await H.view_items(ctx, {});
    expect(viewed(calls)).toEqual([["u_good"], ["u_good"]]);
  });

  it("NIT 7: a placeholder's preallocated id stays out when a tray pick names it", async () => {
    const { ctx, calls } = makeCtx({ placeholders: ["u_gen_pending"], picks: ["u_gen_pending", "u_ok"] });
    expect(pageIds([parse(await H.get_selection(ctx, {} as never))])).toEqual(["u_ok"]);
    await H.view_items(ctx, {} as never);
    expect(viewed(calls)).toEqual([["u_ok"]]);
  });
});

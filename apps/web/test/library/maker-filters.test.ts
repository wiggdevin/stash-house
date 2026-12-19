// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FacetsResponseSchema, ITEM_KINDS, ItemsPageSchema, PillsResponseSchema, RecentSearchesResponseSchema, type FacetsResponse, type ItemsPage } from "@stash/schema";
import { fixtureScope } from "../fixture-store";
import { assertLibraryHome, ctx, get, initTempEnv, send } from "./_helpers";

const env = initTempEnv("stash-maker-lib-");
const { dataHome, getStore, MakeStore, buildMadeItem } = await import("@stash/data");
const [items, facetsRoute, pills, pill, recent, merge, duplicate, prefs, doc] = await Promise.all([
  import("@/app/api/items/route"), import("@/app/api/facets/route"), import("@/app/api/pills/route"), import("@/app/api/pills/[id]/route"),
  import("@/app/api/searches/recent/route"), import("@/app/api/boards/[id]/merge/route"), import("@/app/api/boards/[id]/duplicate/route"),
  import("@/app/api/boards/[id]/prefs/route"), import("@/app/api/items/[id]/doc/route"),
]);

beforeAll(() => assertLibraryHome(dataHome));
afterAll(() => env.cleanup(getStore));

const list = async (q: string): Promise<ItemsPage> => { const r = await items.GET(get(`/api/items${q}`)); expect(r.status).toBe(200); return ItemsPageSchema.parse(await r.json()); };
const facets = async (q = ""): Promise<FacetsResponse> => { const r = await facetsRoute.GET(get(`/api/facets${q}`)); expect(r.status).toBe(200); return FacetsResponseSchema.parse(await r.json()); };

describe("Maker-B filters, facets, pills, searches, board tools, Made, and docs", () => {
  it("computes facets matching totals, ORs lists, ANDs keys, filters colors, and expands pills", async () => {
    const all = await facets();
    expect(all.total).toBe((await list("?limit=1")).pageInfo.total);
    expect(all.kinds.reduce((n, k) => n + k.count, 0)).toBe(all.total);
    expect(all.sources.reduce((n, s) => n + s.count, 0)).toBe(all.total);
    expect(all.made).toBe(0);
    for (const k of all.kinds.slice(0, 4)) {
      const page = await list(`?kinds=${k.kind}&limit=200`);
      expect(page.pageInfo.total).toBe(k.count);
      expect(page.items.every((s) => s.kind === k.kind)).toBe(true);
      expect((await facets(`?kinds=${k.kind}`)).total).toBe(k.count);
    }
    const [a, b] = all.kinds;
    expect((await list(`?kinds=${a!.kind},${b!.kind}&limit=1`)).pageInfo.total).toBe(a!.count + b!.count);
    const src = all.sources[0]!;
    const narrowed = await facets(`?kinds=${a!.kind}&sources=${encodeURIComponent(src.source)}`);
    const nPage = await list(`?kinds=${a!.kind}&sources=${encodeURIComponent(src.source)}&limit=200`);
    expect(nPage.pageInfo.total).toBe(narrowed.total);
    expect(narrowed.kinds.length).toBeGreaterThan(1);
    expect((await list(`?colors=${all.colors[0]!.hex.slice(1)}&limit=1`)).pageInfo.total).toBe(all.colors[0]!.count);

    const video = all.kinds.find((k) => k.kind === "video");
    if (video) expect((await list("?tab=video&limit=1")).pageInfo.total).toBe(video.count);
    expect((await items.GET(get("/api/items?tab=nope&limit=1"))).status).toBe(400);
    expect((await list("?tab=all&limit=1")).pageInfo.total).toBe(all.total);

    const { pill: saved } = (await (await pills.POST(send("/api/pills", "POST", { label: "Fonts and kits", filter: { kinds: ["font-family", "design-kit"] } }))).json()) as { pill: { slug: string } };
    const expected = (all.kinds.find((k) => k.kind === "font-family")?.count ?? 0) + (all.kinds.find((k) => k.kind === "design-kit")?.count ?? 0);
    expect((await list(`?tab=${saved.slug}&limit=1`)).pageInfo.total).toBe(expected);
    expect((await facets(`?tab=${saved.slug}`)).total).toBe(expected);
    expect((await list(`?tab=${saved.slug}&kinds=image&limit=1`)).pageInfo.total).toBe(0);
  });

  it("manages pills, recent searches, board merge/duplicate/prefs, Made board, and packet docs", async () => {
    const { pills: row } = PillsResponseSchema.parse(await (await pills.GET(get("/api/pills"))).json());
    expect(row.slice(0, 1 + ITEM_KINDS.length).map((p) => p.slug)).toEqual(["all", ...ITEM_KINDS]);
    const img = row.find((p) => p.slug === "image")!;
    expect(((await (await pill.PATCH(send(`/api/pills/${img.id}`, "PATCH", { label: "Stills", hidden: true }), ctx(img.id))).json()) as { pill: unknown }).pill).toMatchObject({ label: "Stills", hidden: true });
    expect((await pill.DELETE(send(`/api/pills/${img.id}`, "DELETE"), ctx(img.id))).status).toBe(409);
    expect((await pill.PATCH(send("/api/pills/x", "PATCH", { label: "" }), ctx("x"))).status).toBe(400);
    expect((await pill.PATCH(send("/api/pills/x", "PATCH", { label: "ok" }), ctx("x"))).status).toBe(404);
    expect((await pills.POST(send("/api/pills", "POST", { label: "x", filter: { colors: ["red"] } }))).status).toBe(400);

    await recent.POST(send("/api/searches/recent", "POST", { q: "neon" }));
    expect(RecentSearchesResponseSchema.parse(await (await recent.POST(send("/api/searches/recent", "POST", { q: "serif" }))).json()).searches.map((s) => s.q)).toEqual(["serif", "neon"]);
    expect((await recent.POST(send("/api/searches/recent", "POST", { q: "  " }))).status).toBe(400);
    expect(RecentSearchesResponseSchema.parse(await (await recent.DELETE(send("/api/searches/recent?q=NEON", "DELETE"))).json()).searches.map((s) => s.q)).toEqual(["serif"]);
    expect(RecentSearchesResponseSchema.parse(await (await recent.DELETE(send("/api/searches/recent", "DELETE"))).json()).searches).toEqual([]);

    const store = getStore(fixtureScope()), ids = (await list("?limit=8")).items.map((s) => s.id);
    const target = store.createBoard({ title: "Target" }), source = store.createBoard({ title: "Source" });
    store.addSaves(target.id, ids.slice(0, 3)); store.addSaves(source.id, ids.slice(2, 6));
    expect(((await (await merge.POST(send(`/api/boards/${target.id}/merge?preview=1`, "POST", { sourceIds: [source.id] }), ctx(target.id))).json()) as { impact: unknown }).impact).toEqual({ targetId: target.id, moved: 3, duplicates: 1, deletedBoards: [source.id], totalAfter: 6 });
    expect((await merge.POST(send(`/api/boards/${target.id}/merge`, "POST", { sourceIds: [source.id] }), ctx(target.id))).status).toBe(200);
    expect(store.getBoard(source.id)).toBeNull();
    expect((await list(`?board=${target.id}&limit=50`)).items.map((s) => s.id)).toEqual(ids.slice(0, 6));
    expect((await merge.POST(send(`/api/boards/${target.id}/merge`, "POST", { sourceIds: ["motion"] }), ctx(target.id))).status).toBe(404);
    expect((await merge.POST(send(`/api/boards/${target.id}/merge`, "POST", { sourceIds: [] }), ctx(target.id))).status).toBe(400);

    expect(((await (await duplicate.POST(send(`/api/boards/${target.id}/duplicate?preview=1`, "POST", {}), ctx(target.id))).json()) as { impact: unknown }).impact).toEqual({ sourceId: target.id, title: "Target copy", items: 6 });
    expect((await duplicate.POST(send(`/api/boards/${target.id}/duplicate`, "POST"), ctx(target.id))).status).toBe(400);
    const copy = ((await (await duplicate.POST(send(`/api/boards/${target.id}/duplicate`, "POST", {}), ctx(target.id))).json()) as { board: { id: string; title: string } }).board;
    expect([copy.title, (await list(`?board=${copy.id}&limit=50`)).items.map((s) => s.id)]).toEqual(["Target copy", ids.slice(0, 6)]);

    expect(((await (await prefs.PUT(send(`/api/boards/${target.id}/prefs`, "PUT", { sort: "random", seed: 1234 }), ctx(target.id))).json()) as { prefs: unknown }).prefs).toEqual({ boardId: target.id, sort: "random", seed: 1234 });
    const shuffled = (await list(`?board=${target.id}&limit=50`)).items.map((s) => s.id);
    expect((await list(`?board=${target.id}&limit=50`)).items.map((s) => s.id)).toEqual(shuffled);
    expect((await list(`?board=${target.id}&sort=custom&limit=50`)).items.map((s) => s.id)).toEqual(ids.slice(0, 6));
    expect((await prefs.GET(get("/api/boards/motion/prefs"), ctx("motion"))).status).toBe(200);
    expect((await prefs.GET(get("/api/boards/nope/prefs"), ctx("nope"))).status).toBe(404);
    expect((await prefs.PUT(send(`/api/boards/${target.id}/prefs`, "PUT", { sort: "sideways" }), ctx(target.id))).status).toBe(400);

    store.registerCanvas("c_test", "Fixture");
    const makes = new MakeStore(store), make = makes.ensure({ canvasId: "c_test", frameId: "f_1", makeType: "ad", title: "Poster" });
    const madeItem = buildMadeItem({ make, payload: { media: { root: "store", path: "makes/x/out.png" }, width: 800, height: 600 }, cover: { media: { root: "store", path: "makes/x/out.png" }, width: 800, height: 600 }, sources: [] });
    store.putItem(madeItem);
    makes.update(make.id, { status: "saved", itemId: madeItem.id });
    makes.update(makes.ensure({ canvasId: "c_test", frameId: "f_2", makeType: "ad", title: "Gone" }).id, { status: "saved", itemId: "u_gone" });
    expect((await list("?board=made&limit=10")).items.map((s) => s.id)).toEqual([madeItem.id]);
    expect([(await facets()).made, (await list("?board=made&kinds=video&limit=10")).pageInfo.total]).toEqual([1, 0]);

    let checked = 0;
    for (const s of (await list("?q=motionsites&limit=50")).items) {
      const clean = (await (await doc.GET(get(`/api/items/${s.id}/doc`), ctx(s.id))).json()) as { markdown: string | null };
      const raw = (await (await doc.GET(get(`/api/items/${s.id}/doc?raw=1`), ctx(s.id))).json()) as { markdown: string | null };
      if (raw.markdown === null) continue;
      expect(clean.markdown).toBeTruthy();
      if (/^## prompt\b/im.test(raw.markdown)) expect(clean.markdown).toMatch(/^## prompt\b/im);
      checked++;
    }
    expect(checked).toBeGreaterThan(0);
  });
});

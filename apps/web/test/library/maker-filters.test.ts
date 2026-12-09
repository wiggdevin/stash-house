// @vitest-environment node
import { fixtureScope } from "../fixture-store";
/**
 * Maker-B library routes against the REAL data home (read-only) and a temp user store: pill tabs, multi-filters,
 * facets (counts equal listing totals), the Made board, recent searches, board prefs, merge and duplicate.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FacetsResponseSchema,
  ItemsPageSchema,
  ITEM_KINDS,
  PillsResponseSchema,
  RecentSearchesResponseSchema,
  type FacetsResponse,
  type ItemsPage,
} from "@stash/schema";

const dir = mkdtempSync(join(tmpdir(), "stash-maker-lib-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const { dataHome, getStore, MakeStore, buildMadeItem } = await import("@stash/data");
const items = await import("@/app/api/items/route");
const facetsRoute = await import("@/app/api/facets/route");
const pills = await import("@/app/api/pills/route");
const pill = await import("@/app/api/pills/[id]/route");
const recent = await import("@/app/api/searches/recent/route");
const merge = await import("@/app/api/boards/[id]/merge/route");
const duplicate = await import("@/app/api/boards/[id]/duplicate/route");
const prefs = await import("@/app/api/boards/[id]/prefs/route");
const doc = await import("@/app/api/items/[id]/doc/route");

const base = "http://stash.test";
const get = (path: string) => new Request(base + path);
const send = (path: string, method: string, body?: unknown) =>
  new Request(base + path, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

beforeAll(() => {
  if (!existsSync(join(dataHome(), "library.json"))) throw new Error(`STASH data home missing at ${dataHome()}`);
});
afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

async function list(query: string): Promise<ItemsPage> {
  const res = await items.GET(get(`/api/items${query}`));
  expect(res.status).toBe(200);
  return ItemsPageSchema.parse(await res.json());
}
async function facets(query = ""): Promise<FacetsResponse> {
  const res = await facetsRoute.GET(get(`/api/facets${query}`));
  expect(res.status).toBe(200);
  return FacetsResponseSchema.parse(await res.json());
}

describe("multi-filters and facets", () => {
  it("counts every kind once and matches the listing totals", async () => {
    const all = await facets();
    expect(all.total).toBe((await list("?limit=1")).pageInfo.total);
    expect(all.kinds.reduce((n, k) => n + k.count, 0)).toBe(all.total);
    expect(all.sources.reduce((n, s) => n + s.count, 0)).toBe(all.total);
    expect(all.colors.length).toBeGreaterThan(0);
    expect(all.made).toBe(0);
    for (const k of all.kinds.slice(0, 4)) {
      const page = await list(`?kinds=${k.kind}&limit=200`);
      expect(page.pageInfo.total).toBe(k.count);
      expect(page.items.every((s) => s.kind === k.kind)).toBe(true);
      expect((await facets(`?kinds=${k.kind}`)).total).toBe(k.count);
    }
  });

  it("ORs inside a list and ANDs across keys", async () => {
    const all = await facets();
    const [a, b] = all.kinds;
    const both = await list(`?kinds=${a!.kind},${b!.kind}&limit=1`);
    expect(both.pageInfo.total).toBe(a!.count + b!.count);
    const src = all.sources[0]!;
    const narrowed = await facets(`?kinds=${a!.kind}&sources=${encodeURIComponent(src.source)}`);
    const page = await list(`?kinds=${a!.kind}&sources=${encodeURIComponent(src.source)}&limit=200`);
    expect(page.pageInfo.total).toBe(narrowed.total);
    expect(page.items.every((s) => s.kind === a!.kind && s.source === src.source)).toBe(true);
    // Kind counts leave the kind filter out, so the pill row still shows every kind's count.
    expect(narrowed.kinds.length).toBeGreaterThan(1);
  });

  it("filters by colour bucket via the facet swatch", async () => {
    const all = await facets();
    const c = all.colors[0]!;
    const page = await list(`?colors=${c.hex.slice(1)}&limit=1`);
    expect(page.pageInfo.total).toBe(c.count);
  });

  it("expands built-in and saved pill tabs; an unknown tab falls back to All", async () => {
    const all = await facets();
    const video = all.kinds.find((k) => k.kind === "video");
    if (video) expect((await list("?tab=video&limit=1")).pageInfo.total).toBe(video.count);
    expect((await list("?tab=nope&limit=1")).pageInfo.total).toBe(all.total);
    expect((await list("?tab=all&limit=1")).pageInfo.total).toBe(all.total);

    const created = await pills.POST(send("/api/pills", "POST", { label: "Fonts and kits", filter: { kinds: ["font-family", "design-kit"] } }));
    expect(created.status).toBe(201);
    const { pill: saved } = (await created.json()) as { pill: { id: string; slug: string } };
    const expected = (all.kinds.find((k) => k.kind === "font-family")?.count ?? 0) + (all.kinds.find((k) => k.kind === "design-kit")?.count ?? 0);
    expect((await list(`?tab=${saved.slug}&limit=1`)).pageInfo.total).toBe(expected);
    expect((await facets(`?tab=${saved.slug}`)).total).toBe(expected);
    // A tab and a kinds filter intersect.
    expect((await list(`?tab=${saved.slug}&kinds=image&limit=1`)).pageInfo.total).toBe(0);
  });
});

describe("pills routes", () => {
  it("lists built-ins, renames, hides, moves and refuses deleting a built-in", async () => {
    const res = await pills.GET(get("/api/pills"));
    const { pills: row } = PillsResponseSchema.parse(await res.json());
    expect(row.slice(0, 1 + ITEM_KINDS.length).map((p) => p.slug)).toEqual(["all", ...ITEM_KINDS]);
    const image = row.find((p) => p.slug === "image")!;
    const patched = await pill.PATCH(send(`/api/pills/${image.id}`, "PATCH", { label: "Stills", hidden: true }), ctx(image.id));
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as { pill: { label: string; hidden: boolean } }).pill).toMatchObject({ label: "Stills", hidden: true });
    expect((await pill.DELETE(send(`/api/pills/${image.id}`, "DELETE"), ctx(image.id))).status).toBe(409);
    expect((await pill.PATCH(send(`/api/pills/x`, "PATCH", { label: "" }), ctx("x"))).status).toBe(400);
    expect((await pill.PATCH(send(`/api/pills/x`, "PATCH", { label: "ok" }), ctx("x"))).status).toBe(404);
    expect((await pills.POST(send("/api/pills", "POST", { label: "x", filter: { colors: ["red"] } }))).status).toBe(400);
  });
});

describe("recent searches route", () => {
  it("records, lists newest first, and clears", async () => {
    await recent.POST(send("/api/searches/recent", "POST", { q: "neon" }));
    const res = await recent.POST(send("/api/searches/recent", "POST", { q: "serif" }));
    const body = RecentSearchesResponseSchema.parse(await res.json());
    expect(body.searches.map((s) => s.q)).toEqual(["serif", "neon"]);
    expect((await recent.POST(send("/api/searches/recent", "POST", { q: "  " }))).status).toBe(400);
    const one = RecentSearchesResponseSchema.parse(await (await recent.DELETE(send("/api/searches/recent?q=NEON", "DELETE"))).json());
    expect(one.searches.map((s) => s.q)).toEqual(["serif"]);
    const none = RecentSearchesResponseSchema.parse(await (await recent.DELETE(send("/api/searches/recent", "DELETE"))).json());
    expect(none.searches).toEqual([]);
  });
});

describe("board tools routes", () => {
  it("previews and merges, duplicates, and keeps a seeded random sort", async () => {
    const store = getStore(fixtureScope());
    const ids = (await list("?limit=8")).items.map((s) => s.id);
    const target = store.createBoard({ title: "Target" });
    const source = store.createBoard({ title: "Source" });
    store.addSaves(target.id, ids.slice(0, 3));
    store.addSaves(source.id, ids.slice(2, 6));

    const preview = await merge.POST(send(`/api/boards/${target.id}/merge?preview=1`, "POST", { sourceIds: [source.id] }), ctx(target.id));
    expect(preview.status).toBe(200);
    expect(((await preview.json()) as { impact: unknown }).impact).toEqual({
      targetId: target.id,
      moved: 3,
      duplicates: 1,
      deletedBoards: [source.id],
      totalAfter: 6,
    });
    expect(store.getBoard(source.id)).not.toBeNull();
    const done = await merge.POST(send(`/api/boards/${target.id}/merge`, "POST", { sourceIds: [source.id] }), ctx(target.id));
    expect(done.status).toBe(200);
    expect(store.getBoard(source.id)).toBeNull();
    expect((await list(`?board=${target.id}&limit=50`)).items.map((s) => s.id)).toEqual(ids.slice(0, 6));
    expect((await merge.POST(send(`/api/boards/${target.id}/merge`, "POST", { sourceIds: ["motion"] }), ctx(target.id))).status).toBe(404);
    expect((await merge.POST(send(`/api/boards/${target.id}/merge`, "POST", { sourceIds: [] }), ctx(target.id))).status).toBe(400);

    const dupPreview = await duplicate.POST(send(`/api/boards/${target.id}/duplicate?preview=1`, "POST", {}), ctx(target.id));
    expect(((await dupPreview.json()) as { impact: unknown }).impact).toEqual({ sourceId: target.id, title: "Target copy", items: 6 });
    expect((await duplicate.POST(send(`/api/boards/${target.id}/duplicate`, "POST"), ctx(target.id))).status).toBe(400);
    const dup = await duplicate.POST(send(`/api/boards/${target.id}/duplicate`, "POST", {}), ctx(target.id));
    expect(dup.status).toBe(201);
    const copy = ((await dup.json()) as { board: { id: string; title: string } }).board;
    expect(copy.title).toBe("Target copy");
    expect((await list(`?board=${copy.id}&limit=50`)).items.map((s) => s.id)).toEqual(ids.slice(0, 6));

    const put = await prefs.PUT(send(`/api/boards/${target.id}/prefs`, "PUT", { sort: "random", seed: 1234 }), ctx(target.id));
    expect(((await put.json()) as { prefs: unknown }).prefs).toEqual({ boardId: target.id, sort: "random", seed: 1234 });
    const shuffled = (await list(`?board=${target.id}&limit=50`)).items.map((s) => s.id);
    expect([...shuffled].sort()).toEqual([...ids.slice(0, 6)].sort());
    expect((await list(`?board=${target.id}&limit=50`)).items.map((s) => s.id)).toEqual(shuffled);
    // An explicit sort in the request wins over the prefs.
    expect((await list(`?board=${target.id}&sort=custom&limit=50`)).items.map((s) => s.id)).toEqual(ids.slice(0, 6));
    expect((await prefs.GET(get(`/api/boards/motion/prefs`), ctx("motion"))).status).toBe(200);
    expect((await prefs.GET(get(`/api/boards/nope/prefs`), ctx("nope"))).status).toBe(404);
    expect((await prefs.PUT(send(`/api/boards/${target.id}/prefs`, "PUT", { sort: "sideways" }), ctx(target.id))).status).toBe(400);
  });
});

describe("Made board", () => {
  it("lists saved makes newest first and skips ids that no longer resolve", async () => {
    const store = getStore(fixtureScope());
    store.registerCanvas("c_test","Fixture");
    const makes = new MakeStore(store);
    const make = makes.ensure({ canvasId: "c_test", frameId: "f_1", makeType: "ad", title: "Poster" });
    const madeItem = buildMadeItem({
      make,
      payload: { media: { root: "store", path: "makes/x/out.png" }, width: 800, height: 600 },
      cover: { media: { root: "store", path: "makes/x/out.png" }, width: 800, height: 600 },
      sources: [],
    });
    store.putItem(madeItem);
    makes.update(make.id, { status: "saved", itemId: madeItem.id });
    const ghost = makes.ensure({ canvasId: "c_test", frameId: "f_2", makeType: "ad", title: "Gone" });
    makes.update(ghost.id, { status: "saved", itemId: "u_gone" });

    const page = await list("?board=made&limit=10");
    expect(page.items.map((s) => s.id)).toEqual([madeItem.id]);
    expect((await facets()).made).toBe(1);
    expect((await list("?board=made&kinds=video&limit=10")).pageInfo.total).toBe(0);
  });
});

describe("doc route", () => {
  it("cleans packet docs for display and answers the file as is with raw=1", async () => {
    const page = await list("?q=motionsites&limit=50");
    let checked = 0;
    for (const s of page.items) {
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

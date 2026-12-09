// @vitest-environment node
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { buildUserItem, createCredential, getStore, MakeStore, setFavorite } from "@stash/data";
import { fixtureScope } from "../fixture-store";
import * as itemRoute from "@/app/api/items/[id]/route";
import * as itemsRoute from "@/app/api/items/route";
import * as facetRoute from "@/app/api/facets/route";
import * as saves from "@/app/api/ext/saves/route";
import * as me from "@/app/api/ext/me/route";
import * as pills from "@/app/api/pills/route";
import { ItemsPageSchema, FacetsResponseSchema, PillsResponseSchema, type StashItem } from "@stash/schema";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));

const lib = join(dirname(process.env.STASH_DB!), "library");
const base = "http://127.0.0.1:5680";
const req = (path: string, method = "GET", body?: unknown) => new Request(base + path, {
  method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
});
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const store = () => getStore(fixtureScope());
const scopes = ["boards:read", "boards:create", "saves:create", "saves:read-own"];
let token: string;
beforeAll(() => {
  mkdirSync(lib);
  writeFileSync(join(lib, "library.json"), JSON.stringify({
    version: 1, generated: "fixture", boards: [], items: [{
      id: "library-fixture", source: "fixture", boards: [], title: "Library logo", tags: ["type:logo"],
      kind: "image", file: "fixture.png", remote: null, poster: null, width: 1, height: 1,
      sourceUrl: "https://example.test/library",
    }],
  }));
  vi.stubEnv("STASH_DATA_HOME", lib);
  token = createCredential(store(), { kind: "extension", name: "fixture", scopes }).token;
});
afterAll(() => { store().close(); vi.unstubAllEnvs(); });

const PNG = new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,13,0x49,0x48,0x44,0x52,0,0,0,1,0,0,0,1,8,6,0,0,0,0x1f,0x15,0xc4,0x89,0,0,0,0,0x49,0x45,0x4e,0x44,0xae,0x42,0x60,0x82]);
const MP4 = new Uint8Array([0,0,0,24,0x66,0x74,0x79,0x70,0x69,0x73,0x6f,0x6d,0,0,2,0,0x69,0x73,0x6f,0x6d,0x6d,0x70,0x34,0x32,0,0,0,8,0x6d,0x6f,0x6f,0x76]);
const meta = (over: Record<string, unknown> = {}) => ({
  kind: "link", method: "panel", pageUrl: "https://example.test/gallery", pageTitle: "Filing fixture",
  extVersion: "0.1.0", clientSaveId: crypto.randomUUID(), ...over,
});
function save(m: unknown, file?: Uint8Array<ArrayBuffer>, extra?: string, replayId?: string) {
  const form = new FormData();
  form.set("meta", JSON.stringify(m));
  if (file) form.set("file", new Blob([file]), "fixture");
  if (extra) form.set(extra, "forbidden");
  return saves.POST(new Request(base + "/api/ext/saves", {
    method: "POST", headers: { authorization: `Bearer ${token}`, origin: "chrome-extension://omfligbknbaighjgoaldjeoojnmficbm",
      "sec-fetch-site": "none", ...(replayId ? { "x-stash-client-save-id": replayId } : {}) }, body: form,
  }));
}
async function stash(m: unknown, file?: Uint8Array<ArrayBuffer>): Promise<StashItem> {
  const res = await save(m, file);
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json()).item;
}
async function list(query = "") {
  const res = await itemsRoute.GET(req("/api/items?" + query));
  expect(res.status).toBe(200);
  return ItemsPageSchema.parse(await res.json());
}
async function facets(query = "") {
  const res = await facetRoute.GET(req("/api/facets?" + query));
  expect(res.status).toBe(200);
  return FacetsResponseSchema.parse(await res.json());
}
async function patch(id: string, body: unknown) {
  return itemRoute.PATCH(req("/api/items/" + id, "PATCH", body), ctx(id));
}
const ids = (page: Awaited<ReturnType<typeof list>>) => page.items.map(i => i.id);

describe("reference filing through the Saver and library routes", () => {
  it("files image, video and link under exactly their chosen type without changing media or rights", async () => {
    for (const [kind, referenceType, file] of [["image", "logo", PNG], ["video", "motion", MP4], ["link", "typography", undefined]] as const) {
      const m = meta({ kind, referenceType, pageTitle: "Typed trio" });
      const item = await stash(m, file);
      expect(item).toMatchObject({ kind, referenceType, rights: { basis: "unreviewed", commercialUse: false },
        provenance: { origin: "user", source: "extension", sourceUrl: m.pageUrl, sourceMeta: { pageUrl: m.pageUrl, clientSaveId: m.clientSaveId } }, tags: [] });
      expect(store().getItem(item.id)).toEqual(item);
      const query = `q=Typed%20trio&type=${referenceType}`;
      expect((await list(query)).items).toEqual([expect.objectContaining({ id: item.id, kind, referenceType })]);
      expect((await facets(query)).total).toBe(1);
    }
  });

  it("keeps legacy JSON, an old-client save and literal type:logo tags unfiled", async () => {
    const old = buildUserItem({ kind: "link", title: "Unfiled fixture old", payload: { url: "https://example.test/old" } });
    const tagged = buildUserItem({ kind: "link", title: "Unfiled fixture tagged", tags: ["type:logo"], payload: { url: "https://example.test/tagged" } });
    store().putItem(old); store().putItem(tagged);
    const untyped = await stash(meta({ pageTitle: "Unfiled fixture extension" }));
    expect(store().getItem(old.id)).not.toHaveProperty("referenceType");
    expect(untyped).not.toHaveProperty("referenceType");
    expect(ids(await list("q=Unfiled%20fixture")).sort()).toEqual([old.id, tagged.id, untyped.id].sort());
    for (const type of ["logo","typography","ui","web","motion","illustration","photo","icon","palette","3d","packaging","print"]) {
      expect((await list(`q=Unfiled%20fixture&type=${type}`)).pageInfo.total).toBe(0);
    }
    expect((await facets("q=Unfiled%20fixture")).types).toEqual([]);
    expect(ids(await list("q=Library%20logo&type=logo"))).toEqual([]);
  });

  it("keeps meta strict and replays read-only, with no amended type", async () => {
    const m = meta({ referenceType: "ui" });
    const original = await stash(m);
    for (const [key, value] of Object.entries({ tags: ["x"], rights: {}, owned: true, provenance: {}, colors: ["#ffffff"], unknown: true, referenceType: "fonts" })) {
      expect((await save(meta({ referenceType: "ui", [key]: value }))).status).toBe(400);
    }
    expect((await save(meta({ referenceType: "ui" }), undefined, "extra")).status).toBe(400);
    for (const header of [undefined, m.clientSaveId]) {
      const replay = await save({ ...m, referenceType: "web" }, undefined, undefined, header);
      expect(replay.status).toBe(200);
      expect((await replay.json()).item).toEqual(original);
    }
    expect(store().getItem(original.id)?.referenceType).toBe("ui");
  });

  it("patches a user item only: omitted keeps, null clears, invalid is refused", async () => {
    const item = buildUserItem({ kind: "link", title: "Patch fixture", payload: { url: "https://example.test/patch" } });
    store().putItem(item);
    const set = await patch(item.id, { referenceType: "icon" });
    expect(set.status).toBe(200);
    expect((await set.json()).item.referenceType).toBe("icon");
    expect((await (await patch(item.id, { title: "Updated" })).json()).item.referenceType).toBe("icon");
    expect((await patch(item.id, { referenceType: "fonts" })).status).toBe(400);
    expect(store().getItem(item.id)?.referenceType).toBe("icon");
    const clear = await patch(item.id, { referenceType: null });
    expect(clear.status).toBe(200);
    expect((await clear.json()).item).not.toHaveProperty("referenceType");
    expect(store().getItem(item.id)).not.toHaveProperty("referenceType");
    expect((await patch("library-fixture", { referenceType: "logo" })).status).toBe(403);
  });

  it("counts the type dimension with itself left out, honours kind, board, favourite and Made before paging", async () => {
    const s = store();
    const board = s.createBoard({ title: "Filing board" });
    const make = (kind: "image" | "link", referenceType: "logo" | "photo", title: string) => {
      const item = buildUserItem(kind === "image"
        ? { kind, referenceType, title, payload: { media: { root: "remote", url: "https://example.test/image.png" }, width: 10, height: 10 } }
        : { kind, referenceType, title, payload: { url: "https://example.test" } });
      s.putItem(item);
      return item;
    };
    const a = make("image", "logo", "Facet fixture A");
    const b = make("image", "logo", "Facet fixture B");
    const c = make("image", "photo", "Facet fixture C");
    const other = make("link", "logo", "Facet fixture link");
    const notFav = make("image", "logo", "Facet fixture not favourite");
    const offBoard = make("image", "logo", "Facet fixture off board");
    s.addSaves(board.id, [a.id,b.id,c.id,other.id,notFav.id]);
    for (const i of [a,b,c,other,offBoard]) setFavorite(s,i.id,true);
    s.registerCanvas("c_filing", "Fixture");
    const makes = new MakeStore(s);
    for (const [n,i] of [a,b,c,other,notFav].entries()) {
      const m = makes.ensure({ canvasId: "c_filing", frameId: "f_" + n, makeType: "ad", title: i.title });
      makes.update(m.id, { status: "saved", itemId: i.id });
    }
    for (const boardId of [board.id, "made"]) {
      const query = `board=${boardId}&kind=image&favorite=1&type=logo&limit=1`;
      const page = await list(query);
      const counts = await facets(query);
      expect(page.pageInfo.total).toBe(2);
      expect(page.items).toHaveLength(1);
      expect(page.pageInfo.nextCursor).toBe("1");
      expect(counts.total).toBe(page.pageInfo.total);
      expect(counts.types).toEqual([{ type: "logo", count: 2 }, { type: "photo", count: 1 }]);
    }
    for (const type of ["fonts", "logo,photo", "logo&type=photo"]) {
      expect((await itemsRoute.GET(req("/api/items?type=" + type))).status).toBe(400);
      expect((await facetRoute.GET(req("/api/facets?type=" + type))).status).toBe(400);
    }
  });

  it("does not persist type chips; a saved pill labelled motion retains its slug and intersects", async () => {
    const response = await pills.POST(req("/api/pills", "POST", { label: "motion", filter: { q: "Saved filter fixture" } }));
    expect(response.status).toBe(201);
    const { pill } = await response.json();
    const before = PillsResponseSchema.parse(await (await pills.GET(req("/api/pills"))).json());
    const a = await stash(meta({ pageTitle: "Saved filter fixture A", referenceType: "motion" }));
    const b = await stash(meta({ pageTitle: "Saved filter fixture B", referenceType: "logo" }));
    await stash(meta({ pageTitle: "Outside saved filter", referenceType: "motion" }));
    expect(ids(await list("tab=" + pill.slug)).sort()).toEqual([a.id,b.id].sort());
    expect(ids(await list("tab=" + pill.slug + "&type=motion"))).toEqual([a.id]);
    expect((await facets("tab=" + pill.slug + "&type=motion")).types).toEqual([{ type: "logo", count: 1 },{ type: "motion", count: 1 }]);
    expect(PillsResponseSchema.parse(await (await pills.GET(req("/api/pills"))).json())).toEqual(before);
  });

  it("home honours tab and type only, not hand-typed hidden browse keys", async () => {
    const { default: HomePage } = await import("@/app/(library)/(browse)/page");
    await stash(meta({ kind: "image", referenceType: "logo", pageTitle: "Home fixture" }), PNG);
    const expected = await list("type=logo&tab=image");
    expect(expected.pageInfo.total).toBeGreaterThan(0);
    const page = await HomePage({ searchParams: Promise.resolve({
      tab: "image", type: "logo", q: "does not exist", kind: "video", kinds: "video",
      sources: "not-a-source", colors: "ff0000", board: "made", favorite: "1", sort: "oldest", cursor: "99",
    }) });
    const grid = page.props.children.at(-1).props;
    expect(grid.query).toEqual({ tab: "image", type: "logo", limit: 60 });
    expect(grid.initial.pageInfo.total).toBe(expected.pageInfo.total);
    expect(grid.initial.items.map((i: { id: string }) => i.id)).toEqual(expected.items.map(i => i.id));
  });

  it("accepts older facets responses without a types field as unfiled", async () => {
    const { types: _types, ...legacy } = await facets();
    expect(FacetsResponseSchema.parse(legacy)).toEqual({ ...legacy, types: [] });
  });

  it("advertises typed saves without expanding token scope; old requests still save", async () => {
    const response = await me.GET(new Request(base + "/api/ext/me", { headers: { authorization: `Bearer ${token}` } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ capabilities: { referenceType: true }, scopes });
    expect(await stash(meta())).not.toHaveProperty("referenceType");
  });
});

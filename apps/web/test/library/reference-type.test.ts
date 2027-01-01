// @vitest-environment node
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildUserItem, createCredential, getStore, MakeStore, setFavorite } from "@stash/data";
import { FacetsResponseSchema, ItemsPageSchema, PillsResponseSchema, type StashItem } from "@stash/schema";
import * as me from "@/app/api/ext/me/route";
import * as saves from "@/app/api/ext/saves/route";
import * as facetRoute from "@/app/api/facets/route";
import * as itemRoute from "@/app/api/items/[id]/route";
import * as itemsRoute from "@/app/api/items/route";
import * as pills from "@/app/api/pills/route";
import { fixtureScope } from "../fixture-store";
import { BASE, ctx, MP4_MIN, PNG_1X1, send } from "./_helpers";

vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));
const lib = join(dirname(process.env.STASH_DB!), "library"), store = () => getStore(fixtureScope());
const scopes = ["boards:read", "boards:create", "saves:create", "saves:read-own"];
let token = "";
beforeAll(() => {
  mkdirSync(lib);
  writeFileSync(join(lib, "library.json"), JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [{ id: "library-fixture", source: "fixture", boards: [], title: "Library logo", tags: ["type:logo"], kind: "image", file: "fixture.png", remote: null, poster: null, width: 1, height: 1, sourceUrl: "https://example.test/library" }] }));
  vi.stubEnv("STASH_DATA_HOME", lib);
  token = createCredential(store(), { kind: "extension", name: "fixture", scopes }).token;
});
afterAll(() => { store().close(); vi.unstubAllEnvs(); });

const meta = (over: Record<string, unknown> = {}) => ({ kind: "link", method: "panel", pageUrl: "https://example.test/gallery", pageTitle: "Filing fixture", extVersion: "0.1.0", clientSaveId: crypto.randomUUID(), ...over });
function save(m: unknown, file?: Uint8Array<ArrayBuffer>, extra?: string, replayId?: string) {
  const form = new FormData(); form.set("meta", JSON.stringify(m));
  if (file) form.set("file", new Blob([file]), "fixture");
  if (extra) form.set(extra, "forbidden");
  return saves.POST(new Request(BASE + "/api/ext/saves", { method: "POST", headers: { authorization: `Bearer ${token}`, origin: "chrome-extension://omfligbknbaighjgoaldjeoojnmficbm", "sec-fetch-site": "none", ...(replayId ? { "x-stash-client-save-id": replayId } : {}) }, body: form }));
}
const stash = async (m: unknown, file?: Uint8Array<ArrayBuffer>): Promise<StashItem> => { const r = await save(m, file); expect(r.status).toBe(201); return (await r.json()).item; };
const list = async (q = "") => ItemsPageSchema.parse(await (await itemsRoute.GET(send("/api/items?" + q, "GET"))).json());
const facets = async (q = "") => FacetsResponseSchema.parse(await (await facetRoute.GET(send("/api/facets?" + q, "GET"))).json());
const patch = (id: string, body: unknown) => itemRoute.PATCH(send("/api/items/" + id, "PATCH", body), ctx(id));
const ids = (p: Awaited<ReturnType<typeof list>>) => p.items.map((i) => i.id);

describe("reference filing through Saver & library routes", () => {
  it("files image/video/link with strict meta, read-only replay, PATCH semantics, and unfiled legacy items", async () => {
    for (const [kind, referenceType, file] of [["image", "logo", PNG_1X1], ["video", "motion", MP4_MIN], ["link", "typography", undefined]] as const) {
      const m = meta({ kind, referenceType, pageTitle: "Typed trio" }), item = await stash(m, file);
      expect(item).toMatchObject({ kind, referenceType, rights: { basis: "unreviewed", commercialUse: false }, provenance: { origin: "user", source: "extension", sourceUrl: m.pageUrl }, tags: [] });
      expect((await list(`q=Typed%20trio&type=${referenceType}`)).items).toEqual([expect.objectContaining({ id: item.id, kind, referenceType })]);
      expect((await facets(`q=Typed%20trio&type=${referenceType}`)).total).toBe(1);
    }

    const old = buildUserItem({ kind: "link", title: "Unfiled fixture old", payload: { url: "https://example.test/old" } });
    const tagged = buildUserItem({ kind: "link", title: "Unfiled fixture tagged", tags: ["type:logo"], payload: { url: "https://example.test/tagged" } });
    store().putItem(old); store().putItem(tagged);
    const untyped = await stash(meta({ pageTitle: "Unfiled fixture extension" }));
    expect(ids(await list("q=Unfiled%20fixture")).sort()).toEqual([old.id, tagged.id, untyped.id].sort());
    expect([(await facets("q=Unfiled%20fixture")).types, ids(await list("q=Library%20logo&type=logo"))]).toEqual([[], []]);

    const m = meta({ referenceType: "ui" }), original = await stash(m);
    for (const [k, v] of Object.entries({ tags: ["x"], rights: {}, owned: true, provenance: {}, colors: ["#ffffff"], unknown: true, referenceType: "fonts" })) expect((await save(meta({ referenceType: "ui", [k]: v }))).status).toBe(400);
    expect((await save(meta({ referenceType: "ui" }), undefined, "extra")).status).toBe(400);
    for (const hdr of [undefined, m.clientSaveId]) { const rep = await save({ ...m, referenceType: "web" }, undefined, undefined, hdr); expect([rep.status, (await rep.json()).item]).toEqual([200, original]); }

    const pItem = buildUserItem({ kind: "link", title: "Patch fixture", payload: { url: "https://example.test/patch" } });
    store().putItem(pItem);
    expect((await (await patch(pItem.id, { referenceType: "icon" })).json()).item.referenceType).toBe("icon");
    expect((await (await patch(pItem.id, { title: "Updated" })).json()).item.referenceType).toBe("icon");
    expect((await patch(pItem.id, { referenceType: "fonts" })).status).toBe(400);
    expect((await (await patch(pItem.id, { referenceType: null })).json()).item).not.toHaveProperty("referenceType");
    expect((await patch("library-fixture", { referenceType: "logo" })).status).toBe(403);
  });

  it("handles facets across boards/Made, saved pill intersection, HomePage filtering, legacy facets, and /ext/me capabilities", async () => {
    const s = store(), board = s.createBoard({ title: "Filing board" });
    const make = (kind: "image" | "link", referenceType: "logo" | "photo", title: string) => {
      const it = buildUserItem(kind === "image" ? { kind, referenceType, title, payload: { media: { root: "remote", url: "https://example.test/image.png" }, width: 10, height: 10 } } : { kind, referenceType, title, payload: { url: "https://example.test" } });
      s.putItem(it); return it;
    };
    const [a, b, c, other, notFav, offBoard] = [make("image", "logo", "FA"), make("image", "logo", "FB"), make("image", "photo", "FC"), make("link", "logo", "FL"), make("image", "logo", "FN"), make("image", "logo", "FO")];
    s.addSaves(board.id, [a.id, b.id, c.id, other.id, notFav.id]);
    for (const i of [a, b, c, other, offBoard]) setFavorite(s, i.id, true);
    s.registerCanvas("c_filing", "Fixture");
    const makes = new MakeStore(s);
    [a, b, c, other, notFav].forEach((i, n) => makes.update(makes.ensure({ canvasId: "c_filing", frameId: "f_" + n, makeType: "ad", title: i.title }).id, { status: "saved", itemId: i.id }));
    for (const bid of [board.id, "made"]) {
      const q = `board=${bid}&kind=image&favorite=1&type=logo&limit=1`, p = await list(q), f = await facets(q);
      expect([p.pageInfo.total, p.items.length, p.pageInfo.nextCursor, f.total, f.types]).toEqual([2, 1, "1", 2, [{ type: "logo", count: 2 }, { type: "photo", count: 1 }]]);
    }
    for (const bad of ["fonts", "logo,photo", "logo&type=photo"]) {
      expect((await itemsRoute.GET(send("/api/items?type=" + bad, "GET"))).status).toBe(400);
      expect((await facetRoute.GET(send("/api/facets?type=" + bad, "GET"))).status).toBe(400);
    }

    const { pill } = await (await pills.POST(send("/api/pills", "POST", { label: "motion", filter: { q: "Saved filter fixture" } }))).json();
    const beforePills = PillsResponseSchema.parse(await (await pills.GET(send("/api/pills", "GET"))).json());
    const sa = await stash(meta({ pageTitle: "Saved filter fixture A", referenceType: "motion" }));
    const sb = await stash(meta({ pageTitle: "Saved filter fixture B", referenceType: "logo" }));
    await stash(meta({ pageTitle: "Outside saved filter", referenceType: "motion" }));
    expect(ids(await list("tab=" + pill.slug)).sort()).toEqual([sa.id, sb.id].sort());
    expect(ids(await list("tab=" + pill.slug + "&type=motion"))).toEqual([sa.id]);
    expect(PillsResponseSchema.parse(await (await pills.GET(send("/api/pills", "GET"))).json())).toEqual(beforePills);

    const { default: HomePage } = await import("@/app/(library)/(browse)/page");
    await stash(meta({ kind: "image", referenceType: "logo", pageTitle: "Home fixture" }), PNG_1X1);
    const expected = await list("type=logo&tab=image&work=hide");
    const page = await HomePage({ searchParams: Promise.resolve({ tab: "image", type: "logo", q: "does not exist", kind: "video", kinds: "video", sources: "x", colors: "ff0000", board: "made", favorite: "1", sort: "oldest", cursor: "99" }) });
    const grid = page.props.children.at(-1).props;
    expect([grid.query, grid.initial.pageInfo.total]).toEqual([{ tab: "image", type: "logo", work: "hide", limit: 60 }, expected.pageInfo.total]);

    const { types: _t, ...legacy } = await facets();
    expect(FacetsResponseSchema.parse(legacy)).toEqual({ ...legacy, types: [] });
    expect(await (await me.GET(new Request(BASE + "/api/ext/me", { headers: { authorization: `Bearer ${token}` } }))).json()).toMatchObject({ capabilities: { referenceType: true }, scopes });
    expect(await stash(meta())).not.toHaveProperty("referenceType");
  });
});

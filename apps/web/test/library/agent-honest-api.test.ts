// @vitest-environment node
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { sharedFixtureStore } from "../fixture-store";
import * as items from "@/app/api/items/route";
import * as item from "@/app/api/items/[id]/route";
import * as crop from "@/app/api/items/[id]/crop/route";
import * as uploads from "@/app/api/uploads/route";
import * as boards from "@/app/api/boards/route";
import * as board from "@/app/api/boards/[id]/route";
import * as saves from "@/app/api/saves/route";
import { resolveMagick } from "@/library/server/crop";

const home = mkdtempSync(join(dirname(process.env.STASH_DB!), "honest-"));
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAwAAAAIAQMAAAD3KoyyAAAAA1BMVEX/pQDKkkGbAAAAC0lEQVQI12NgwA4AABgAAU0HakgAAAAASUVORK5CYII=", "base64");
writeFileSync(join(home, "still.png"), png);
writeFileSync(join(home, "library.json"), JSON.stringify({
  version: 1, generated: "fixture", boards: [{ id: "motion", title: "Motion" }],
  items: [{ id: "still", source: "fixture", boards: ["motion"], title: "Géist", tags: ["typography"],
    colors: ["#F76B15"], kind: "image", file: "still.png", remote: null, poster: null, width: 12, height: 8,
    sourceUrl: "https://example.test/still" }],
}));
vi.stubEnv("STASH_DATA_HOME", home);
const snapshot = () => [statSync(home).ctimeMs, ...readdirSync(home).map(name => {
  const path = join(home, name);
  return [name, statSync(path).ctimeMs, readFileSync(path)];
})];
const before = snapshot();
afterEach(() => expect(snapshot()).toEqual(before));
afterAll(() => vi.unstubAllEnvs());
const url = "http://127.0.0.1:5590/api/";
const req = (path: string, body?: unknown, method = body ? "POST" : "GET") =>
  new Request(url + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const list = (query: string) => items.GET(req("items?" + query));
const save = (boardId: string) => saves.POST(req("saves", { boardId, itemIds: ["still"] }));
const newBoard = (parentId: string | null = null) => sharedFixtureStore().createBoard({ title: "Example", parentId }).id;

it.each([
  ["cursor=abc", 400, "safe integer"], ["cursor=2abc", 400, "safe integer"],
  ["colors=orange", 400, "six-digit hex"],
  ["board=nope", 404, "unknown board"], ["tab=nope", 400, "unknown tab"],
] as const)("rejects %s", async (query, status, words) => {
  const res = await list(query);
  expect(res.status).toBe(status);
  expect(await res.text()).toContain(words);
});

it("labels boards and refuses library saves", async () => {
  const id = newBoard();
  const res = await save("motion");
  expect(res.status).toBe(403);
  expect(await res.json()).toEqual({ error: "board motion is a read-only library board; save to a user board" });
  const listing = await boards.GET(req("boards"));
  expect(listing.status).toBe(200);
  expect((await listing.json()).boards).toEqual(expect.arrayContaining([
    expect.objectContaining({ id, writable: true }), expect.objectContaining({ id: "motion", writable: false }),
    expect.objectContaining({ id: "made", writable: false }),
  ]));
});

it("previews and reports the board cascade", async () => {
  const id = newBoard(), child = newBoard(id);
  const descendant = newBoard(child);
  await save(descendant);
  await save(child);
  await save(id);
  const impact = { boardIds: [id, child, descendant], removedSaves: 3 };
  const remove = (suffix: string) => board.DELETE(req("boards/" + id + suffix, undefined, "DELETE"), ctx(id));
  const preview = await remove("?preview=1");
  expect(preview.status).toBe(200);
  expect(await preview.json()).toEqual({ preview: true, impact });
  expect(sharedFixtureStore().listSaves(child)).toHaveLength(1);
  const result = await remove("");
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ deleted: id, ...impact });
  expect(sharedFixtureStore().getBoard(child)).toBeNull();
  expect(sharedFixtureStore().getBoard(descendant)).toBeNull();
});

it.each(["q=geist", "q=Géist", "colors=%23F76B15"])("matches %s", async query => {
  const res = await list(query);
  expect(res.status).toBe(200);
  expect((await res.json()).items[0]?.title).toBe("Géist");
});
it.each(['"type"', "logo -font", "type*"])("warns for %s", async q => {
  const res = await list("q=" + encodeURIComponent(q));
  expect(res.status).toBe(200);
  expect((await res.json()).warnings).toEqual([expect.stringContaining("plain words, all required")]);
});
it("suggests a near tag", async () => {
  const res = await list("q=tipography");
  expect(res.status).toBe(200);
  expect((await res.json()).suggestions).toEqual(["typography"]);
});

it("distinguishes existing saves", async () => {
  const id = newBoard();
  const first = await save(id), repeat = await save(id);
  expect(first.status).toBe(201);
  expect(repeat.status).toBe(200);
  const body = await first.json();
  expect(body.created).toBe(true);
  expect(await repeat.json()).toEqual({ ...body, created: false });
});

const box = { x: 0, y: 0, width: 6, height: 6, sourceWidth: 12, sourceHeight: 8 };
const cut = (extra = {}) => crop.POST(req("items/still/crop", { ...box, ...extra }), ctx("still"));
it("explains stale library timestamps", async () => {
  const res = await cut({ sourceUpdatedAt: "stale" });
  expect(res.status).toBe(409);
  expect(await res.text()).toContain("sourceUpdatedAt: null");
});
const pixelIt = !resolveMagick() && process.env.CI ? it.skip : it;
pixelIt("accepts an omitted library timestamp", async () => {
  const res = await cut();
  expect(res.status).toBe(201);
  expect((await res.json()).item.provenance.origin).toBe("derived");
});
pixelIt("explains derived edit refusals", async () => {
  const { item: { id } } = await (await cut({ sourceUpdatedAt: null })).json();
  const res = await item.PATCH(req("items/" + id, { title: "Edit" }, "PATCH"), ctx(id));
  expect(res.status).toBe(400);
  expect((await res.json()).detail).toBe("derived item: edit not allowed");
});
pixelIt("reads stored image dimensions", async () => {
  const form = new FormData();
  form.set("file", new Blob([new Uint8Array(png)]), "still.png");
  const upload = await uploads.POST(new Request(url + "uploads", { method: "POST", body: form }));
  expect(upload.status).toBe(201);
  const { media } = await upload.json();
  const res = await items.POST(req("items", { title: "Uploaded", kind: "image", payload: { media } }));
  expect(res.status).toBe(201);
  const { item: uploaded } = await res.json();
  expect(uploaded).toMatchObject({ title: "Uploaded", payload: { width: 12, height: 8 }, cover: { width: 12, height: 8 } });
  const stale = await crop.POST(req("items/" + uploaded.id + "/crop", box), ctx(uploaded.id));
  expect(stale.status).toBe(409);
  expect(await stale.text()).toContain("send its updatedAt as sourceUpdatedAt");
});
it("leaves the library tree and bytes unchanged across requests", () => expect(snapshot()).toEqual(before));

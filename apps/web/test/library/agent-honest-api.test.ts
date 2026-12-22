// @vitest-environment node
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import * as boards from "@/app/api/boards/route";
import * as board from "@/app/api/boards/[id]/route";
import * as crop from "@/app/api/items/[id]/crop/route";
import * as item from "@/app/api/items/[id]/route";
import * as items from "@/app/api/items/route";
import * as saves from "@/app/api/saves/route";
import * as uploads from "@/app/api/uploads/route";
import { resolveMagick } from "@/library/server/crop";
import { sharedFixtureStore } from "../fixture-store";
import { ctx } from "./_helpers";

const home = mkdtempSync(join(dirname(process.env.STASH_DB!), "honest-"));
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAwAAAAIAQMAAAD3KoyyAAAAA1BMVEX/pQDKkkGbAAAAC0lEQVQI12NgwA4AABgAAU0HakgAAAAASUVORK5CYII=", "base64");
writeFileSync(join(home, "still.png"), png);
writeFileSync(join(home, "library.json"), JSON.stringify({
  version: 1, generated: "fixture", boards: [{ id: "motion", title: "Motion" }],
  items: [{ id: "still", source: "fixture", boards: ["motion"], title: "Géist", tags: ["typography"], colors: ["#F76B15"], kind: "image", file: "still.png", remote: null, poster: null, width: 12, height: 8, sourceUrl: "https://example.test/still" }],
}));
vi.stubEnv("STASH_DATA_HOME", home);
const snapshot = () => [statSync(home).ctimeMs, ...readdirSync(home).map((n) => { const p = join(home, n); return [n, statSync(p).ctimeMs, readFileSync(p)]; })];
const before = snapshot();
afterEach(() => expect(snapshot()).toEqual(before));
afterAll(() => vi.unstubAllEnvs());

const url = "http://127.0.0.1:5590/api/";
const req = (path: string, body?: unknown, method = body ? "POST" : "GET") => new Request(url + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const list = (q: string) => items.GET(req("items?" + q));
const save = (boardId: string) => saves.POST(req("saves", { boardId, itemIds: ["still"] }));
const newBoard = (parentId: string | null = null) => sharedFixtureStore().createBoard({ title: "Example", parentId }).id;
const box = { x: 0, y: 0, width: 6, height: 6, sourceWidth: 12, sourceHeight: 8 };
const cut = (extra = {}) => crop.POST(req("items/still/crop", { ...box, ...extra }), ctx("still"));

it("validates query errors, board writability/cascade, search warnings/suggestions, idempotent saves, and crop timestamps", async () => {
  for (const [q, status, words] of [["cursor=abc", 400, "safe integer"], ["cursor=2abc", 400, "safe integer"], ["colors=orange", 400, "six-digit hex"], ["board=nope", 404, "unknown board"], ["tab=nope", 400, "unknown tab"]] as const) {
    const r = await list(q);
    expect(r.status, q).toBe(status);
    expect(await r.text(), q).toContain(words);
  }
  const bId = newBoard();
  expect((await save("motion")).status).toBe(403);
  expect((await (await boards.GET(req("boards"))).json()).boards).toEqual(expect.arrayContaining([expect.objectContaining({ id: bId, writable: true }), expect.objectContaining({ id: "motion", writable: false }), expect.objectContaining({ id: "made", writable: false })]));

  const id = newBoard(), child = newBoard(id), desc = newBoard(child);
  await save(desc); await save(child); await save(id);
  const impact = { boardIds: [id, child, desc], removedSaves: 3 };
  const shown = await (await board.DELETE(req(`boards/${id}?preview=1`, undefined, "DELETE"), ctx(id))).json();
  expect(shown).toEqual({ preview: true, impact: { ...impact, digest: expect.stringMatching(/^[0-9a-f]{64}$/) } });
  expect(await (await board.DELETE(req(`boards/${id}?digest=${shown.impact.digest}`, undefined, "DELETE"), ctx(id))).json()).toEqual({ deleted: id, ...impact, undoId: expect.stringMatching(/^bd_[0-9a-f]{32}$/) });
  expect([sharedFixtureStore().getBoard(child), sharedFixtureStore().getBoard(desc)]).toEqual([null, null]);

  for (const q of ["q=geist", "q=Géist", "colors=%23F76B15"]) expect((await (await list(q)).json()).items[0]?.title).toBe("Géist");
  for (const q of ['"type"', "logo -font", "type*"]) expect((await (await list("q=" + encodeURIComponent(q))).json()).warnings).toEqual([expect.stringContaining("plain words, all required")]);
  expect((await (await list("q=tipography")).json()).suggestions).toEqual(["typography"]);

  const sb = newBoard(), first = await save(sb), repeat = await save(sb), body = await first.json();
  expect([first.status, repeat.status, body.created]).toEqual([201, 200, true]);
  expect(body.createdIds).toEqual([body.saves[0].id]);
  expect(await repeat.json()).toEqual({ ...body, created: false, createdIds: [] });
  expect((await cut({ sourceUpdatedAt: "stale" })).status).toBe(409);
});

const pixelIt = !resolveMagick() && process.env.CI ? it.skip : it;
pixelIt("accepts omitted library timestamp, explains derived patch refusal, and probes uploaded dimensions", async () => {
  expect(((await (await cut()).json()).item.provenance.origin)).toBe("derived");
  const { item: { id } } = await (await cut({ sourceUpdatedAt: null })).json();
  const res = await item.PATCH(req("items/" + id, { title: "Edit" }, "PATCH"), ctx(id));
  expect([res.status, (await res.json()).detail]).toEqual([400, "derived item: edit not allowed"]);

  const form = new FormData(); form.set("file", new Blob([new Uint8Array(png)]), "still.png");
  const { media } = await (await uploads.POST(new Request(url + "uploads", { method: "POST", body: form }))).json();
  const { item: uploaded } = await (await items.POST(req("items", { title: "Uploaded", kind: "image", payload: { media } }))).json();
  expect(uploaded).toMatchObject({ title: "Uploaded", payload: { width: 12, height: 8 }, cover: { width: 12, height: 8 } });
  const stale = await crop.POST(req(`items/${uploaded.id}/crop`, box), ctx(uploaded.id));
  expect(stale.status).toBe(409);
  expect(await stale.text()).toContain("send its updatedAt as sourceUpdatedAt");
});

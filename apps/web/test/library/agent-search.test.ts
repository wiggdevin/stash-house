// @vitest-environment node
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { setFavorite } from "@stash/data";
import * as items from "@/app/api/items/route";
import { sharedFixtureStore } from "../fixture-store";

const home = mkdtempSync(join(dirname(process.env.STASH_DB!), "agent-search-"));
const row = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  id, source: "fixture", boards: ["drinks"], title, tags: [], kind: "image", file: null, remote: "https://example.test/" + id + ".jpg",
  poster: null, width: 10, height: 10, sourceUrl: "https://example.test/" + id, ...extra,
});
writeFileSync(join(home, "library.json"), JSON.stringify({
  version: 1, generated: "fixture", boards: [{ id: "drinks", title: "Cocktail Hour" }, { id: "type", title: "Type Specimens" }],
  items: [
    row("a", "Amber bottle on a bar", { tags: ["bottle", "glass"], colors: ["#8D5B3C"], run: "2026-01-01" }),
    row("b", "Blood orange still life", { tags: ["fruit"], colors: ["#E5484D"], run: "2026-01-02" }),
    row("c", "Night poster", { tags: ["drinks", "bottle"], colors: ["#0A0A0A"], run: "2026-01-03" }),
    row("d", "Géist specimen", { boards: ["type"], tags: ["typography"], typefaces: ["Geist Mono"], colors: ["#3E46FF"], run: "2026-01-04" }),
    row("e", "Green bottle label", { tags: ["label"], colors: ["#30A46C"], run: "2026-01-05" }),
    row("f", "Quiet room", { boards: ["type"], tags: ["interior"], colors: ["#FDFDFD"], run: "2026-01-06" }),
    row("g", "Bottle and blood drinks", { tags: ["bottle"], colors: ["#E5484D"], run: "2026-01-07" }),
    row("h", "Ice", { kind: "video", tags: ["drinks"], colors: ["#7B7B7B"], run: "2026-01-08" }),
  ],
}));
vi.stubEnv("STASH_DATA_HOME", home);
afterAll(() => vi.unstubAllEnvs());

const url = "http://127.0.0.1:5590/api/";
const get = (q: string) => items.GET(new Request(url + "items?" + q));
const json = async (q: string) => { const r = await get(q); expect(r.status).toBe(200); return r.json() as Promise<Record<string, unknown> & { items: { id: string }[]; pageInfo: { nextCursor: string | null; total: number } }>; };
const ids = (p: { items: { id: string }[] }) => p.items.map((s) => s.id);
const agent = (q: string) => json(`agent=1&${q}`);

let userItem = "", userBoard = "";
beforeAll(async () => {
  const res = await items.POST(new Request(url + "items", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "prompt", title: "Bottle prompt", tags: ["blood"], payload: { text: "a red bottle" } }) }));
  userItem = ((await res.json()) as { item: { id: string } }).item.id;
  const store = sharedFixtureStore();
  userBoard = store.createBoard({ title: "Moody Bar" }).id;
  store.addSaves(userBoard, ["f", "c", userItem]);
  setFavorite(store, "e", true); setFavorite(store, userItem, true);
});

const UI_QUERIES = ["", "q=bottle", "q=red%20bottle", "q=bottle%20blood", "q=geist", "q=G%C3%A9ist", "q=typography", "q=cocktail", "q=bottle&kind=image", "q=drinks&kind=video", "board=drinks&q=bottle", "board=type", "favorite=1", "favorite=1&q=bottle", "colors=E5484D", "colors=E5484D&q=bottle", "q=bottle&limit=1", "q=bottle&limit=1&cursor=1", "q=bottle&sort=oldest", "q=zzzz", "q=botle", "q=%22bottle%22", "sort=newest&limit=3", "kinds=image,video&q=drinks"];

it("keeps UI listings byte-identical and supports ranked agent search, filters, paging, and empty states", async () => {
  const out: string[] = [];
  for (const q of [...UI_QUERIES, `board=${userBoard}`, `board=${userBoard}&q=bottle`]) { const r = await get(q); out.push(`${q} ${r.status} ${await r.text()}`); }
  const text = out.join("\n").replaceAll(userItem, "<USER_ITEM>").replaceAll(userBoard, "<USER_BOARD>");
  expect(createHash("sha256").update(text).digest("hex")).toBe("94ec00cd5b3dc5083062a124c80a330f982746409c8f09448bed771411bbcb38");

  const any = await agent("q=bottle%20blood%20whisky");
  expect([any.match, ids(any), any.terms, any.pageInfo.total]).toEqual(["any", ["g", userItem, "a", "b", "e", "c"], [{ term: "bottle", count: 5 }, { term: "blood", count: 3 }, { term: "whisky", count: 0 }], 6]);

  const strict = await agent("q=bottle%20blood%20drinks");
  expect([strict.match, ids(strict), ids(await json("q=cocktail")).length, ids(await agent("q=red%20bottle")), ids(await agent("q=grey"))]).toEqual(["all", ["g"], 0, ["g"], ["h"]]);
  expect(((await agent("q=cocktail")).items.find((s) => s.id === "c") as unknown as { boardTitles: string[] }).boardTitles).toEqual(["Cocktail Hour", "Moody Bar"]);

  const vid = await agent("kind=video&q=bottle%20drinks");
  expect([vid.match, ids(vid), vid.terms]).toEqual(["any", ["h"], [{ term: "bottle", count: 0 }, { term: "drinks", count: 1 }]]);
  expect(ids(await agent("favorite=1&q=bottle")).sort()).toEqual(["e", userItem].sort());
  expect(ids(await agent(`board=${userBoard}&q=blood`))).toEqual([userItem]);

  const seen: string[] = [];
  let cursor: string | null = "0";
  while (cursor !== null) { const p = await agent(`q=bottle%20blood%20whisky&limit=2&cursor=${cursor}`); seen.push(...ids(p)); cursor = p.pageInfo.nextCursor; }
  expect(seen).toEqual(ids(await agent("q=bottle%20blood%20whisky&limit=50")));

  expect(await agent("q=zzzz%20qqqq")).toMatchObject({ items: [], pageInfo: { total: 0, nextCursor: null }, match: "any", terms: [{ term: "zzzz", count: 0 }, { term: "qqqq", count: 0 }] });
  expect(await agent("q=zzzz")).toMatchObject({ items: [], match: "all", terms: [{ term: "zzzz", count: 0 }] });
  expect([(await get("agent=2")).status, (await get("agent=1&match=some")).status]).toEqual([400, 400]);
  expect(ids(await agent("q=bottle%20blood%20drinks&match=any"))[0]).toBe("g");
});

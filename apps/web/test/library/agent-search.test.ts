// @vitest-environment node
// Spec 1A: the agent's search (agent=1) and proof that the UI listing for the same query is unchanged.
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { setFavorite } from "@stash/data";
import { sharedFixtureStore } from "../fixture-store";
import * as items from "@/app/api/items/route";

const home = mkdtempSync(join(dirname(process.env.STASH_DB!), "agent-search-"));
const row = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  id, source: "fixture", boards: ["drinks"], title, tags: [], kind: "image", file: null, remote: "https://example.test/" + id + ".jpg",
  poster: null, width: 10, height: 10, sourceUrl: "https://example.test/" + id, ...extra,
});
writeFileSync(join(home, "library.json"), JSON.stringify({
  version: 1, generated: "fixture",
  boards: [{ id: "drinks", title: "Cocktail Hour" }, { id: "type", title: "Type Specimens" }],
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
const get = (query: string) => items.GET(new Request(url + "items?" + query));
const json = async (query: string) => {
  const res = await get(query);
  expect(res.status).toBe(200);
  return res.json() as Promise<Record<string, unknown> & { items: { id: string }[]; pageInfo: { nextCursor: string | null; total: number } }>;
};
const ids = (page: { items: { id: string }[] }) => page.items.map((s) => s.id);

let userItem = "";
let userBoard = "";
beforeAll(async () => {
  const res = await items.POST(new Request(url + "items", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "prompt", title: "Bottle prompt", tags: ["blood"], payload: { text: "a red bottle" } }),
  }));
  expect(res.status).toBe(201);
  userItem = ((await res.json()) as { item: { id: string } }).item.id;
  const store = sharedFixtureStore();
  userBoard = store.createBoard({ title: "Moody Bar" }).id;
  store.addSaves(userBoard, ["f", "c", userItem]);
  setFavorite(store, "e", true);
  setFavorite(store, userItem, true);
});

// UI queries: the result for each must stay byte-identical. The hash was recorded on the code before Spec 1A
// (commit 9a97d3d1); only ids that change per run are replaced with fixed tokens.
const UI_QUERIES = [
  "", "q=bottle", "q=red%20bottle", "q=bottle%20blood", "q=geist", "q=G%C3%A9ist", "q=typography", "q=cocktail",
  "q=bottle&kind=image", "q=drinks&kind=video", "board=drinks&q=bottle", "board=type", "favorite=1", "favorite=1&q=bottle",
  "colors=E5484D", "colors=E5484D&q=bottle", "q=bottle&limit=1", "q=bottle&limit=1&cursor=1", "q=bottle&sort=oldest",
  "q=zzzz", "q=botle", "q=%22bottle%22", "sort=newest&limit=3", "kinds=image,video&q=drinks",
];
it("keeps every UI listing byte-identical", async () => {
  const out: string[] = [];
  for (const q of [...UI_QUERIES, `board=${userBoard}`, `board=${userBoard}&q=bottle`]) {
    const res = await get(q);
    out.push(`${q} ${res.status} ${await res.text()}`);
  }
  const text = out.join("\n").replaceAll(userItem, "<USER_ITEM>").replaceAll(userBoard, "<USER_BOARD>");
  expect(createHash("sha256").update(text).digest("hex")).toBe(UI_HASH);
});
const UI_HASH = "94ec00cd5b3dc5083062a124c80a330f982746409c8f09448bed771411bbcb38";

const agent = (query: string) => json(`agent=1&${query}`);
const terms = (page: Record<string, unknown>) => page.terms as { term: string; count: number }[];

it("ranks the any-word fallback and counts each word over the whole filtered set", async () => {
  const page = await agent("q=bottle%20blood%20whisky");
  expect(page.match).toBe("any");
  // g and the user item match two words; g has both in its title, the user item one. Then the one-word rows: those
  // with the word in the title (a, b, e in listing order), then c (word only in a tag).
  expect(ids(page)).toEqual(["g", userItem, "a", "b", "e", "c"]);
  expect(terms(page)).toEqual([{ term: "bottle", count: 5 }, { term: "blood", count: 3 }, { term: "whisky", count: 0 }]);
  expect(page.pageInfo.total).toBe(6);
});

it("keeps all-words matching when it finds something, and searches board titles and colour names", async () => {
  const strict = await agent("q=bottle%20blood%20drinks");
  expect(strict.match).toBe("all");
  expect(ids(strict)).toEqual(["g"]);
  expect(ids(await json("q=cocktail")).length).toBe(0);
  expect(ids(await agent("q=cocktail"))).toEqual(expect.arrayContaining(["a", "b", "c", "e", "g", "h"]));
  expect(ids(await agent("q=red%20bottle"))).toEqual(["g"]);
  expect(ids(await agent("q=grey"))).toEqual(["h"]);
  const one = (await agent("q=cocktail")).items.find((s) => s.id === "c") as unknown as { boardTitles: string[] };
  expect(one.boardTitles).toEqual(["Cocktail Hour", "Moody Bar"]);
});

it("applies kind, favourite and user-board filters before counting", async () => {
  const video = await agent("kind=video&q=bottle%20drinks");
  expect(video.match).toBe("any");
  expect(ids(video)).toEqual(["h"]);
  expect(terms(video)).toEqual([{ term: "bottle", count: 0 }, { term: "drinks", count: 1 }]);
  expect(ids(await agent("favorite=1&q=bottle")).sort()).toEqual(["e", userItem].sort());
  expect(ids(await agent(`board=${userBoard}&q=blood`))).toEqual([userItem]);
});

it("pages without gaps or repeats", async () => {
  const full = ids(await agent("q=bottle%20blood%20whisky&limit=50"));
  const seen: string[] = [];
  let cursor: string | null = "0";
  while (cursor !== null) {
    const page = await agent(`q=bottle%20blood%20whisky&limit=2&cursor=${cursor}`);
    expect(page.match).toBe("any");
    seen.push(...ids(page));
    cursor = page.pageInfo.nextCursor;
  }
  expect(seen).toEqual(full);
});

it("says plainly when nothing matches", async () => {
  const none = await agent("q=zzzz%20qqqq");
  expect(none).toMatchObject({ items: [], pageInfo: { total: 0, nextCursor: null }, match: "any" });
  expect(terms(none)).toEqual([{ term: "zzzz", count: 0 }, { term: "qqqq", count: 0 }]);
  expect(await agent("q=zzzz")).toMatchObject({ items: [], match: "all", terms: [{ term: "zzzz", count: 0 }] });
  expect((await get("agent=2")).status).toBe(400);
  expect((await get("agent=1&match=some")).status).toBe(400);
  expect(ids(await agent("q=bottle%20blood%20drinks&match=any")).slice(0, 1)).toEqual(["g"]);
});

// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/** Site plan route and one-section rebuild (Maker-D): plan round trip, keyed sections, edits that survive a rebuild. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { tempStore } from "../../agent/server/helpers";

tempStore("site-plan-section");
const { getStore, MakeStore, makePath } = await import("@stash/data");
const plan = await import("@/app/api/makes/[makeId]/site/plan/route");
const build = await import("@/app/api/makes/[makeId]/site/build/route");
const edit = await import("@/app/api/makes/[makeId]/site/edit/route");
const section = await import("@/app/api/makes/[makeId]/site/section/route");
const versions = await import("@/app/api/makes/[makeId]/site/versions/route");

const BASE = "http://127.0.0.1:5346";
const H = { host: "127.0.0.1:5346" };
const send = (method: string, body: unknown, extra: Record<string, string> = {}) => ({ method, headers: { ...H, "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const ctx = (makeId: string) => ({ params: Promise.resolve({ makeId }) });
const body = async (res: Response) => (await res.json()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const page = (rev: number) => readFileSync(join(makePath(makeId, `site/r${rev}`).abs, "index.html"), "utf8");

const SPEC = {
  title: "Studio",
  lang: "en",
  palette: ["#151515", "#fdfdfd"],
  fontItemIds: [],
  pages: [
    {
      path: "index",
      title: "Home",
      sections: [
        { key: "hero", name: "Hero", html: `<section class="p-8"><h1 class="text-6xl">Old hero</h1></section>` },
        { key: "work", name: "Work", html: `<h2 class="text-3xl">Work</h2><p>Selected projects.</p>` },
        { key: "footer", name: "Footer", html: `<footer class="py-8"><p>Made in Stash</p></footer>` },
      ],
    },
  ],
};

let makeId = "";
beforeAll(() => {
  makeId = new MakeStore(getStore(fixtureScope("c_plan"))).ensure({ canvasId: "c_plan", frameId: "f_plan", makeType: "site", title: "Studio" }).id;
});

describe("site plan route", () => {
  it("refuses a stale plan from a second tab and keeps the first tab's sections", async () => {
    const id = new MakeStore(getStore(fixtureScope())).ensure({ canvasId: "c_plan", frameId: "f_two_tabs", makeType: "site", title: "Tabs" }).id;
    const get = () => plan.GET(new Request(`${BASE}/x`, { headers: H }), ctx(id));
    const original = await get();
    const revision = original.headers.get("etag") ?? '"missing"';
    const initial = (await body(original)).plan;
    const sections = [{ key: "hero", type: "hero", name: "Hero", brief: "", refs: [] }];
    const put = (next: unknown) => plan.PUT(new Request(`${BASE}/x`, send("PUT", next, { "if-match": revision })), ctx(id));
    expect((await put({ ...initial, sections })).status).toBe(200);
    expect((await put({ ...initial, palette: { itemId: "pal-1", title: "Ink", hexes: ["#111111"] } })).status).toBe(409);
    expect((await body(await get())).plan.sections).toEqual(sections);
  });

  it("answers an empty plan, stores a plan whole and reads it back", async () => {
    const initial = await plan.GET(new Request(`${BASE}/x`, { headers: H }), ctx(makeId));
    expect(await body(initial)).toEqual({ plan: { sections: [], palette: null, fontItemIds: [], mode: "static" } });
    const next = {
      sections: [
        { key: "hero", type: "hero", name: "Hero", brief: "Big type", refs: [{ itemId: "savee-1", role: "background" }] },
        { key: "work", type: "gallery", name: "Work", refs: [] },
      ],
      palette: { itemId: "pal-1", title: "Ink", hexes: ["#111111", "#eeeeee"] },
      fontItemIds: ["fonts-syne"],
    };
    const res = await plan.PUT(new Request(`${BASE}/x`, send("PUT", next, { "if-match": initial.headers.get("etag")! })), ctx(makeId));
    expect(res.status).toBe(200);
    const got = await body(await plan.GET(new Request(`${BASE}/x`, { headers: H }), ctx(makeId)));
    expect(got.plan.sections[1]).toEqual({ key: "work", type: "gallery", name: "Work", brief: "", refs: [] });
    expect(got.plan.palette.hexes).toEqual(["#111111", "#eeeeee"]);
  });

  it("refuses duplicate keys, bad types and agent runs", async () => {
    const dup = { sections: [{ key: "a", type: "hero", name: "A" }, { key: "a", type: "text", name: "B" }] };
    expect((await plan.PUT(new Request(`${BASE}/x`, send("PUT", dup)), ctx(makeId))).status).toBe(400);
    expect((await plan.PUT(new Request(`${BASE}/x`, send("PUT", { sections: [{ key: "a", type: "blog", name: "A" }] })), ctx(makeId))).status).toBe(400);
    expect((await plan.PUT(new Request(`${BASE}/x`, send("PUT", { sections: [] }, { "x-stash-agent-run": "run_1" })), ctx(makeId))).status).toBe(403);
  });
});

describe("rebuild one section", () => {
  it("keeps every other section's bytes and its text edit, then steps back", async () => {
    expect((await build.POST(new Request(`${BASE}/x`, send("POST", { source: "spec", spec: SPEC, expectRev: 0 })), ctx(makeId))).status).toBe(200);
    const v1 = page(1);
    const p = /<p data-stash-id="(s0\w+)">Selected projects\.<\/p>/.exec(v1)![1]!;
    expect((await edit.POST(new Request(`${BASE}/x`, send("POST", { rev: 1, edits: [{ op: "text", page: "index", stashId: p, text: "Recent work." }] })), ctx(makeId))).status).toBe(200);
    const v2 = page(2);

    const res = await section.POST(
      new Request(`${BASE}/x`, send("POST", { rev: 2, key: "hero", name: "Intro", html: `<section class="py-24"><h1 class="text-7xl tracking-tight">New hero</h1></section>` })),
      ctx(makeId),
    );
    expect(res.status).toBe(200);
    const out = await body(res);
    expect(out.version).toMatchObject({ rev: 3, kind: "section", note: "Rebuilt section Intro" });
    const v3 = page(3);
    const cut = (html: string) => html.slice(html.indexOf('data-stash-section="work"') - 40);
    expect(cut(v3)).toBe(cut(v2));
    expect(v3).toContain("Recent work.");
    expect(v3).toContain("New hero");
    expect(v3).not.toContain("Old hero");
    expect(out.state.spec.pages[0].sections[0]).toMatchObject({ key: "hero", name: "Intro" });
    // S3b-1 decision 1: the text edit of rev 2 is in the stored spec too (it was left out before, so a build dropped it).
    expect(out.state.spec.pages[0].sections[1].html).toBe(`<h2 class="text-3xl">Work</h2><p>Recent work.</p>`);
    expect(readFileSync(join(makePath(makeId, "site/r3").abs, "styles.css"), "utf8")).toContain("tracking-tight");

    const stale = await section.POST(new Request(`${BASE}/x`, send("POST", { rev: 2, key: "hero", html: "<p>x</p>" })), ctx(makeId));
    expect(stale.status).toBe(409);
    const missing = await section.POST(new Request(`${BASE}/x`, send("POST", { rev: 3, key: "nope", html: "<p>x</p>" })), ctx(makeId));
    expect(missing.status).toBe(404);

    const back = await body(await versions.POST(new Request(`${BASE}/x`, send("POST", { rev: 3, restoreRev: 2 })), ctx(makeId)));
    expect(back.version).toMatchObject({ rev: 4, kind: "restore", fromRev: 2 });
    expect(page(4)).toBe(v2);
    expect(back.state.spec.pages[0].sections[0].name).toBe("Hero");
  });
});

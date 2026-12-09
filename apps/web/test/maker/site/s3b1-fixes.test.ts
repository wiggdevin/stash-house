// @vitest-environment node
/**
 * S3b-1 fix batch (review .tmp/review-maker-canvas-3b1.md): one regression test per finding, named "fix-<id>". The
 * library resolver module is replaced by spies, so the routes (which pass no resolver of their own) are counted too.
 */
import { fixtureScope } from "../../fixture-store";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tempStore } from "../../agent/server/helpers";
import { SiteStateSchema as OldStateSchema, SiteWriteResponseSchema as OldWriteSchema } from "./fixtures/a12716a-site-schema";

const lib = vi.hoisted(() => ({
  files: {} as Record<string, string>,
  reads: [] as { itemId: string; slot: string }[],
  fontReads: 0,
  /** Runs inside a resolve call, before it answers (a writer that lands meanwhile). */
  during: null as null | ((itemId: string) => void),
}));
vi.mock("@/maker/site/resolve", async (orig) => {
  const { readFileSync: read } = await import("node:fs");
  return {
    ...(await orig<object>()),
    resolveSiteMedia: (ref: { itemId: string }, _find: unknown, _store: unknown, slot = "any") => {
      lib.reads.push({ itemId: ref.itemId, slot });
      lib.during?.(ref.itemId);
      const f = lib.files[ref.itemId];
      if (!f) return null;
      if (slot === "image" && f.endsWith(".mp4")) return { file: lib.files.img_1!, bytes: read(lib.files.img_1!).length };
      return { file: f, bytes: read(f).length };
    },
    resolveSiteFonts: (ids: readonly string[]) => {
      lib.fontReads++;
      return { fonts: ids.map((itemId) => ({ itemId, family: "Testa", files: [] })), warnings: [] };
    },
  };
});

const dir = tempStore("site-s3b1-fixes");
mkdirSync(join(dir, "library"));
writeFileSync(join(dir, "library", "library.json"), JSON.stringify({ version: 1, generated: "2026-12-09", boards: [], items: [] }));
process.env.STASH_DATA_HOME = join(dir, "library");
const { commitMakeVersion, getStore, MakeStore, makePath } = await import("@stash/data");
const { mediaFileName, ScrubEncodeError } = await import("@stash/maker/site");
const { buildSiteRev, editSiteRev, rebuildSectionRev, restoreSiteRev, siteState, SCRUB_FALLBACK_WARNING } = await import("@/maker/site/service");
const { writeSitePlan, EMPTY_PLAN } = await import("@/maker/site/plan-store");
const { siteScrubCacheDir } = await import("@/maker/site/paths");
const { editsSinceBuild } = await import("@/maker/site/versions");
const { agentGlobals } = await import("@/agent-server/state");
const buildRoute = await import("@/app/api/makes/[makeId]/site/build/route");
const editRoute = await import("@/app/api/makes/[makeId]/site/edit/route");
const sectionRoute = await import("@/app/api/makes/[makeId]/site/section/route");
const stateRoute = await import("@/app/api/makes/[makeId]/site/route");

const BASE = "http://127.0.0.1:5346";
const H = { host: "127.0.0.1:5346" };
const json = (b: unknown, extra: Record<string, string> = {}) => ({ method: "POST", headers: { ...H, "content-type": "application/json", ...extra }, body: JSON.stringify(b) });
const ctx = (makeId: string) => ({ params: Promise.resolve({ makeId }) });
const body = async (res: Response) => (await res.json()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const src = join(dir, "src");
mkdirSync(src, { recursive: true });
for (let k = 1; k <= 70; k++) {
  lib.files[`img_${k}`] = join(src, `img${k}.jpg`);
  writeFileSync(lib.files[`img_${k}`]!, `image-bytes-${k}`);
}
lib.files.vid_1 = join(src, "vid.mp4");
writeFileSync(lib.files.vid_1, "fake-mp4-bytes-v1");
writeFileSync(join(src, "scrub.mp4"), "fake-scrub-video");
writeFileSync(join(src, "scrub-poster.jpg"), "fake-scrub-poster");
let encodes = 0;
const deps = (extra: Record<string, unknown> = {}) =>
  ({
    defaultFontFile: null,
    encodeScrub: async () => (encodes++, { video: join(src, "scrub.mp4"), poster: join(src, "scrub-poster.jpg") }),
    ...extra,
  }) as never;

const sc = fixtureScope("c_s3b1f");
const store = () => getStore(sc);
let n = 0;
const newMake = () => new MakeStore(store()).ensure({ canvasId: "c_s3b1f", frameId: `f_s3b1f_${++n}`, makeType: "site", title: "Studio" }).id;
const page = (id: string, rev: number, file = "index.html") => readFileSync(join(makePath(id, `site/r${rev}`).abs, file), "utf8");
const mediaDir = (id: string) => makePath(id, "site/media").abs;
const state = (id: string) => siteState(id, store());
const reads = () => lib.reads.length;

function idOf(html: string, tag: string, text: string): string {
  const m = new RegExp(`<${tag} data-stash-id="(s[0-9a-z]+)"[^>]*>${text.replace(/[.?*+()]/g, "\\$&")}</${tag}>`).exec(html);
  if (!m) throw new Error(`no <${tag}> "${text}"`);
  return m[1]!;
}

const nav = `<nav class="flex gap-4"><a href="index">Home</a><a href="about">About</a></nav>`;
const SPEC = {
  title: "Studio",
  lang: "en",
  mode: "static" as const,
  palette: ["#101010", "#fafafa"],
  fontItemIds: [] as string[],
  header: { html: nav },
  footer: { html: `<p class="text-sm">Made by Studio</p>` },
  pages: [
    {
      path: "index",
      title: "Home",
      sections: [
        { key: "hero", name: "Hero", html: `<section class="p-8"><h1 class="text-5xl">Hello there</h1><p>Intro text</p><img src="stash:img_1" class="w-full" alt="Hero image"></section>` },
        { key: "work", name: "Work", html: `<h2 id="anchor-work" class="text-3xl">Work</h2><p>Work text</p><a href="https://example.com/">Elsewhere</a>` },
      ],
    },
    { path: "about", title: "About", sections: [{ key: "team", name: "Team", html: `<h2>Team</h2><p>We are a team.</p>` }] },
  ],
};
type Spec = typeof SPEC;
const onePage = (sections: { key: string; name: string; html: string }[], extra: Partial<Spec> = {}) =>
  ({ ...SPEC, header: undefined, footer: undefined, pages: [{ path: "index", title: "Home", sections }], ...extra }) as unknown as Spec;

async function built(spec: unknown = SPEC, d = deps()): Promise<string> {
  const id = newMake();
  await buildSiteRev(sc, id, spec as never, { expectRev: 0, deps: d });
  return id;
}

/** Everything a refused write must leave as it was. */
const snapshot = (id: string) => ({
  rev: state(id).rev,
  versions: state(id).versions.length,
  spec: JSON.stringify(new MakeStore(store()).get(id)!.spec),
  provenance: readdirSync(makePath(id, "site").abs)
    .filter((f) => /^r\d+$/.test(f))
    .sort()
    .map((f) => readFileSync(join(makePath(id, `site/${f}`).abs, "provenance.json"), "utf8")),
  site: readdirSync(makePath(id, "site").abs).sort(),
  media: readdirSync(mediaDir(id)).sort(),
  // The make's private scrub cache too (verify N4): a refused write leaves no file anywhere.
  scrubCache: existsSync(siteScrubCacheDir(id)) ? readdirSync(siteScrubCacheDir(id)).sort() : null,
});

const live = (run: string, sources: string[] = []) =>
  agentGlobals().runs.set(run, { runId: run, scope: "canvas:c_s3b1f", agentName: "a", conversationId: "c", storeScope: fixtureScope(), allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(sources), push: () => undefined });

describe("fix-B1: the whole resulting spec is validated before any file is written", () => {
  it("an edit that takes a section past 40,000 characters is a 422 with no rev and no files", async () => {
    const big = `<h1>Title</h1><p>${"lorem ".repeat(6500)}</p>`;
    expect(big.length).toBeLessThan(40_000);
    const id = await built(onePage([{ key: "big", name: "Big", html: big }]));
    const before = snapshot(id);
    const edit = { rev: 1, edits: [{ op: "text" as const, page: "index", stashId: idOf(page(id, 1), "h1", "Title"), text: "y".repeat(2000) }] };
    await expect(editSiteRev(sc, id, edit, deps())).rejects.toMatchObject({ status: 422 });
    expect(snapshot(id)).toEqual(before);
  });
});

describe("fix-N4: an edit refused as invalid_spec runs no scrub encode first", () => {
  it("a missing bound scrub file and an over-limit edit: 422 invalid_spec, no encode, no scrub cache file", async () => {
    const film = `<section data-sc-act="scrub" data-sc-span="3"><div data-sc-stage class="sc-stage"><video data-sc-scrub muted playsinline src="stash:vid_1"></video></div></section>`;
    const short = `<h1>Short</h1><p>${"lorem ".repeat(6500)}</p>`;
    const id = await built(onePage([{ key: "film", name: "Film", html: film }, { key: "short", name: "Short", html: short }], { mode: "scroll" } as never));
    // The bound scrub video and the scrub cache are gone; the caller allowed the item again.
    rmSync(siteScrubCacheDir(id), { recursive: true, force: true });
    rmSync(join(mediaDir(id), page(id, 1).match(/src="media\/([^"]+\.mp4)"/)![1]!));
    // The encoder writes into the make's private scrub cache, as the real one does.
    let cacheWrites = 0;
    const caching = deps({
      authorized: ["vid_1"],
      encodeScrub: async () => {
        mkdirSync(siteScrubCacheDir(id), { recursive: true });
        writeFileSync(join(siteScrubCacheDir(id), `enc-${++cacheWrites}.mp4`), "encoded");
        return { video: join(src, "scrub.mp4"), poster: join(src, "scrub-poster.jpg") };
      },
    });
    const before = snapshot(id);
    const edit = { rev: 1, edits: [{ op: "text" as const, page: "index", stashId: idOf(page(id, 1), "h1", "Short"), text: "y".repeat(2000) }] };
    await expect(editSiteRev(sc, id, edit, caching)).rejects.toMatchObject({ status: 422, extra: { code: "invalid_spec" } });
    expect(cacheWrites).toBe(0);
    expect(snapshot(id)).toEqual(before);
  });
});

describe("fix-B2: a new id collision is refused even past the warning cap, and untouched ranges are checked on the final pages", () => {
  // 30 distinct unknown tags per section: 60 distinct warnings fill the cap of 50 before any duplicate-id warning.
  const fill = (name: string) => ({ key: name.toLowerCase(), name, html: Array.from({ length: 30 }, (_, k) => `<x-t${k}>t${k}</x-t${k}>`).join("") });

  it("at the 50-warning cap: a replaced section that takes an anchor of a later section is a 422", async () => {
    const id = await built(onePage([{ key: "hero", name: "Hero", html: "<p>Hero</p>" }, fill("FillA"), fill("FillB"), { key: "work", name: "Work", html: `<h2 id="anchor-work">Work</h2><p>Work text</p>` }]));
    expect(state(id).versions.at(-1)!.warnings.length).toBeGreaterThanOrEqual(50);
    const before = snapshot(id);
    await expect(rebuildSectionRev(sc, id, { rev: 1, key: "hero", html: `<p id="anchor-work">Clash</p>` }, deps())).rejects.toMatchObject({ status: 422, extra: { code: "collision" } });
    expect(snapshot(id)).toEqual(before);
  });

  it("with a duplicate that already existed: a third use in an earlier section is a 422", async () => {
    const id = await built(onePage([
      { key: "first", name: "First", html: "<p>First</p>" },
      { key: "two", name: "Two", html: `<h2 id="anchor-dup">Two</h2>` },
      { key: "three", name: "Three", html: `<h2 id="anchor-dup">Three</h2>` },
    ]));
    expect(page(id, 1)).toMatch(/<h2 data-stash-id="[^"]+" id="anchor-dup">Two<\/h2>/);
    const before = snapshot(id);
    await expect(rebuildSectionRev(sc, id, { rev: 1, key: "first", html: `<p id="anchor-dup">Earlier</p>` }, deps())).rejects.toMatchObject({ status: 422 });
    expect(snapshot(id)).toEqual(before);
  });
});

describe("fix-B3: authorization covers the exact ref and slot the effective spec needs", () => {
  const run = "r_" + "b3".repeat(16);

  it("a ref bound only as an image may not be read fresh as a video by an agent section rebuild (403, zero reads)", async () => {
    const id = await built(onePage([{ key: "hero", name: "Hero", html: `<section><h1>Hi</h1><img src="stash:vid_1" alt="poster"></section>` }]));
    live(run);
    try {
      lib.reads.length = 0;
      const res = await sectionRoute.POST(new Request(`${BASE}/x`, json({ rev: 1, key: "hero", html: `<section><h1>Hi</h1><video src="stash:vid_1"></video></section>` }, { "x-stash-agent-run": run })), ctx(id));
      expect(res.status).toBe(403);
      expect(reads()).toBe(0);
      expect(state(id).rev).toBe(1);
    } finally {
      agentGlobals().runs.delete(run);
    }
  });

  it("after the site plan turned scroll, an agent's Build again of the stored static spec is authorized as the scroll build it is (403, zero reads)", async () => {
    const id = await built();
    writeSitePlan(id, { ...EMPTY_PLAN, mode: "scroll" });
    live(run);
    try {
      lib.reads.length = 0;
      const res = await buildRoute.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: state(id).spec, expectRev: 1 }, { "x-stash-agent-run": run })), ctx(id));
      expect(res.status).toBe(403);
      expect(reads()).toBe(0);
      expect(state(id).rev).toBe(1);
    } finally {
      agentGlobals().runs.delete(run);
    }
  });

  it("an unchanged bound redraw (Build again through the route) never consults the library", async () => {
    const id = await built();
    lib.reads.length = 0;
    const res = await buildRoute.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: state(id).spec, expectRev: 1 })), ctx(id));
    expect(res.status).toBe(200);
    expect(reads()).toBe(0);
  });

  it("the service refuses a fresh read of an item outside the caller's authorized set (403, zero reads)", async () => {
    const id = await built();
    lib.reads.length = 0;
    await expect(rebuildSectionRev(sc, id, { rev: 1, key: "hero", html: `<section><img src="stash:img_2" alt="x"></section>` }, deps({ authorized: [] }))).rejects.toMatchObject({ status: 403 });
    expect(reads()).toBe(0);
  });
});

describe("fix-B4: a refused or failed write never deletes a shared media file", () => {
  it("two writers share one new media file; the loser fails after the winner commits; the winner's file is still there", async () => {
    const id = await built();
    const shared = mediaFileName({ itemId: "img_2", part: null }, lib.files.img_2!);
    lib.during = (itemId) => {
      if (itemId !== "img_3") return;
      lib.during = null;
      // The winner (another process) adopts img_2 into the shared folder if absent, writes its rev and commits.
      const target = join(mediaDir(id), shared);
      if (!existsSync(target)) cpSync(lib.files.img_2!, target);
      const r2 = makePath(id, "site/r2").abs;
      mkdirSync(r2, { recursive: true });
      writeFileSync(join(r2, "index.html"), page(id, 1).replace("</main>", `<img src="media/${shared}" alt="w"></main>`));
      const v1 = state(id).versions.find((v) => v.rev === 1)!;
      commitMakeVersion(store(), { makeId: id, expectRev: 1, kind: "section", json: (rev) => ({ ...v1, rev, kind: "section" }) });
    };
    try {
      await expect(rebuildSectionRev(sc, id, { rev: 1, key: "hero", html: `<section><img src="stash:img_2" alt="a"><img src="stash:img_3" alt="b"></section>` }, deps())).rejects.toMatchObject({ status: 409 });
    } finally {
      lib.during = null;
    }
    expect(state(id).rev).toBe(2);
    expect(existsSync(join(mediaDir(id), shared))).toBe(true);
  });
});

describe("fix-N1: untouched sections are compared by their final, deduped bytes", () => {
  const three = () =>
    onePage([
      { key: "one", name: "One", html: `<p id="anchor-dup">First</p>` },
      { key: "two", name: "Two", html: `<p id="anchor-dup">Second</p>` },
      { key: "three", name: "Three", html: "<p>Third</p>" },
    ]);
  const second = (html: string) => /<p data-stash-id="s[0-9a-z]+"[^>]*>Second<\/p>/.exec(html)![0];

  it("an unrelated edit on a page that already holds a deduped duplicate succeeds, the deduped section unchanged", async () => {
    const id = await built(three());
    expect(second(page(id, 1))).not.toContain('id="anchor-dup"');
    const out = await editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(page(id, 1), "p", "Third"), text: "Third, edited" }] }, deps());
    expect(out.version.rev).toBe(2);
    expect(page(id, 2)).toContain(">Third, edited</p>");
    expect(second(page(id, 2))).toBe(second(page(id, 1)));
  });

  it("a change that really alters another section's final bytes is still refused", async () => {
    const id = await built(three());
    const before = snapshot(id);
    // Without the first use, the dedupe no longer cuts the id of section two: its final bytes would change.
    await expect(rebuildSectionRev(sc, id, { rev: 1, key: "one", html: "<p>First, no id</p>" }, deps())).rejects.toMatchObject({ status: 422, extra: { code: "structure" } });
    expect(snapshot(id)).toEqual(before);
  });
});

describe("fix-B5: the agent build rule counts against the actual base, inside the writer guard", () => {
  const run = "r_" + "b5".repeat(16);
  const agent = { "x-stash-agent-run": run };
  const plain = onePage([{ key: "a", name: "A", html: "<p>One</p>" }]);
  const other = onePage([{ key: "a", name: "A", html: "<p>Another</p>" }]);
  /** r1 build, r2 edit, r3..r200 builds, r201 and r202 restores of r2: the newest 200 rows no longer hold r2. */
  function chain(): string {
    const id = newMake();
    const v = (rev: number, kind: string, fromRev: number | null) => ({ rev, kind, createdAt: "2026-12-09T00:00:00.000Z", note: kind, pages: [{ path: "index", title: "Home", file: "index.html" }], bytes: 1, fromRev, source: null, warnings: [] });
    for (let rev = 1; rev <= 202; rev++) {
      const kind = rev === 2 ? "edit" : rev > 200 ? "restore" : "build";
      commitMakeVersion(store(), { makeId: id, expectRev: rev - 1, kind, json: (r) => v(r, kind, kind === "restore" ? 2 : null), patch: { spec: plain as never } });
    }
    return id;
  }

  it("a restore chain past the newest 200 rows still finds the targeted change (409 has_targeted_changes)", async () => {
    const id = chain();
    live(run);
    try {
      const res = await buildRoute.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: other, expectRev: 202 }, agent)), ctx(id));
      expect(res.status).toBe(409);
      expect((await body(res)).code).toBe("has_targeted_changes");
      expect(state(id).rev).toBe(202);
    } finally {
      agentGlobals().runs.delete(run);
    }
  });

  it("fix-R1: the client count over the listed rows of that history is unknown, not 0", () => {
    const id = chain();
    const listed = state(id);
    expect(listed.versions).toHaveLength(200);
    expect(editsSinceBuild(listed)).toBeNull();
  });

  it("incomplete history (a predecessor row is gone) fails closed (409)", async () => {
    const id = chain();
    store().prepare("DELETE FROM make_versions WHERE workspace_id = :workspace AND make_id = ? AND rev = ?").run(id, 2);
    live(run);
    try {
      const res = await buildRoute.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: other, expectRev: 202 }, agent)), ctx(id));
      expect(res.status).toBe(409);
      expect(state(id).rev).toBe(202);
    } finally {
      agentGlobals().runs.delete(run);
    }
  });

  it("an agent build at rev 0 must send expectRev (409 expect_rev); two concurrent first builds land one", async () => {
    live(run);
    try {
      const id = newMake();
      const none = await buildRoute.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: plain }, agent)), ctx(id));
      expect(none.status).toBe(409);
      expect(await body(none)).toMatchObject({ code: "expect_rev", rev: 0 });
      expect(state(id).rev).toBe(0);
      const both = await Promise.all([plain, other].map((s) => buildRoute.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: s, expectRev: 0 }, agent)), ctx(id))));
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(state(id).rev).toBe(1);
    } finally {
      agentGlobals().runs.delete(run);
    }
  });

  it("an agent run may not build from the canvas (403); no override", async () => {
    const id = await built(plain);
    live(run);
    try {
      const res = await buildRoute.POST(new Request(`${BASE}/x`, json({ source: "canvas", expectRev: 1 }, agent)), ctx(id));
      expect(res.status).toBe(403);
      expect(state(id).rev).toBe(1);
    } finally {
      agentGlobals().runs.delete(run);
    }
  });
});

describe("fix-W1: a section that owns a stored anchor keeps its generated wrapper", () => {
  it("replacing a wrapped section with a single <section> root keeps id and inbound link", async () => {
    const id = await built(onePage([
      { key: "hero", name: "Hero", html: `<p>Hero</p><a href="#work">See work</a>` },
      { key: "work", name: "Work", html: `<h2>Work</h2><p>Work text</p>` },
    ]));
    expect(page(id, 1)).toContain(`id="work"`);
    const out = await rebuildSectionRev(sc, id, { rev: 1, key: "work", html: `<section class="p-4"><h2>New work</h2></section>` }, deps());
    expect(page(id, 2)).toMatch(/<section data-stash-id="[^"]+" data-stash-section="work" id="work"/);
    expect(out.version.warnings.join("\n")).not.toContain("has no target");
  });
});

describe("fix-W2: the media cap counts every final use, pinned and fresh", () => {
  const imgs = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, k) => `<img src="stash:img_${from + k}" alt="i${from + k}">`).join("");
  const sixty = () =>
    onePage([
      { key: "early", name: "Early", html: "<p>Early</p>" },
      { key: "one", name: "One", html: `<div>${imgs(1, 30)}</div>` },
      { key: "two", name: "Two", html: `<div>${imgs(31, 60)}</div>` },
      { key: "late", name: "Late", html: "<p>Late</p>" },
    ]);

  for (const key of ["early", "late"]) {
    it(`at 60 bound images, a new image in the ${key} section is refused (422) and no existing reference is dropped`, async () => {
      const id = await built(sixty());
      expect([...page(id, 1).matchAll(/<img /g)].length).toBe(60);
      const before = snapshot(id);
      await expect(rebuildSectionRev(sc, id, { rev: 1, key, html: `<p>New</p><img src="stash:img_61" alt="new">` }, deps())).rejects.toMatchObject({ status: 422 });
      expect(snapshot(id)).toEqual(before);
    });
  }
});

describe("fix-W3: no source map for an element parse5 moved", () => {
  it("foster parenting: the moved paragraph is not editable, its well-formed neighbours are", async () => {
    const id = await built(onePage([{ key: "a", name: "A", html: `<p>Before</p><table><p>Moved</p></table><p>After</p>` }]));
    const v1 = page(id, 1);
    await expect(editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(v1, "p", "Moved"), text: "M2" }] }, deps())).rejects.toMatchObject({ status: 400, extra: { code: "ambiguous" } });
    const ok = await editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(v1, "p", "Before"), text: "B2" }, { op: "text", page: "index", stashId: idOf(v1, "p", "After"), text: "A2" }] }, deps());
    expect(ok.version.rev).toBe(2);
  });

  it("adoption agency: the repaired formatting elements are not editable, a well-formed neighbour is", async () => {
    const id = await built(onePage([{ key: "a", name: "A", html: `<p>Lead</p><b>1<p>2</b>3</p><p>Tail</p>` }]));
    const v1 = page(id, 1);
    const bs = [...v1.matchAll(/<b data-stash-id="(s[0-9a-z]+)">([^<]*)<\/b>/g)];
    expect(bs.length).toBe(2);
    for (const [, stashId] of bs)
      await expect(editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId: stashId!, text: "X" }] }, deps())).rejects.toMatchObject({ status: 400, extra: { code: "ambiguous" } });
    const ok = await editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(v1, "p", "Tail"), text: "Tail 2" }] }, deps());
    expect(ok.version.rev).toBe(2);
  });
});

describe("fix-W4: every mapping ambiguity during a legacy lift is the named state", () => {
  it("an old hand-edited href on an unmapped link is 409 needs_rebuild, not 400", async () => {
    const id = await built(onePage([{ key: "a", name: "A", html: `<p>Text</p><a href="#one">Link` }]));
    // An older rev: its page differs from the spec by a hand edit, and it has no bindings.
    const r1 = makePath(id, "site/r1").abs;
    const r2 = makePath(id, "site/r2").abs;
    cpSync(r1, r2, { recursive: true });
    writeFileSync(join(r2, "index.html"), page(id, 1).replace(`href="#one"`, `href="#two"`));
    const prov = JSON.parse(readFileSync(join(r2, "provenance.json"), "utf8")) as Record<string, unknown>;
    delete prov.bindings;
    writeFileSync(join(r2, "provenance.json"), JSON.stringify(prov));
    const v1 = state(id).versions.find((v) => v.rev === 1)!;
    commitMakeVersion(store(), { makeId: id, expectRev: 1, kind: "edit", json: (rev) => ({ ...v1, rev, kind: "edit", specSync: undefined }) });
    expect(page(id, 2)).toContain(`href="#two"`);
    await expect(editSiteRev(sc, id, { rev: 2, edits: [{ op: "text", page: "index", stashId: idOf(page(id, 2), "p", "Text"), text: "Text 2" }] }, deps())).rejects.toMatchObject({
      status: 409,
      extra: { code: "needs_rebuild", state: "This version cannot be edited in place" },
    });
    expect(state(id).rev).toBe(2);
  });
});

describe("fix-W5: site-wide warnings come from the final uses", () => {
  const film = `<section data-sc-act="scrub" data-sc-span="3"><div data-sc-stage class="sc-stage"><video data-sc-scrub muted playsinline src="stash:vid_1"></video><p data-sc-cue="0.2">Scroll words</p></div></section>`;
  const failing = deps({
    encodeScrub: async () => {
      throw new ScrubEncodeError("no ffmpeg");
    },
  });

  it("the scrub fallback warning goes away with the last scrub section", async () => {
    const id = await built(onePage([{ key: "film", name: "Film", html: film }, { key: "after", name: "After", html: "<p>After</p>" }], { mode: "scroll" } as never), failing);
    expect(state(id).versions.at(-1)!.warnings).toContain(SCRUB_FALLBACK_WARNING);
    const out = await rebuildSectionRev(sc, id, { rev: 1, key: "film", html: "<p>No film</p>" }, failing);
    expect(out.version.warnings).not.toContain(SCRUB_FALLBACK_WARNING);
    // A later edit does not bring it back either.
    const edit = await editSiteRev(sc, id, { rev: 2, edits: [{ op: "text", page: "index", stashId: idOf(page(id, 2), "p", "After"), text: "After 2" }] }, failing);
    expect(edit.version.warnings).not.toContain(SCRUB_FALLBACK_WARNING);
  });

  it("the scrub fallback warning stays while a scrub use stays", async () => {
    const id = await built(onePage([{ key: "film", name: "Film", html: film }, { key: "after", name: "After", html: "<p>After</p>" }], { mode: "scroll" } as never), failing);
    const edit = await editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(page(id, 1), "p", "After"), text: "After 2" }] }, failing);
    expect(edit.version.warnings).toContain(SCRUB_FALLBACK_WARNING);
  });

  it("a repaired link loses its warning; a bound font's warning stays", async () => {
    const id = await built(onePage([{ key: "a", name: "A", html: `<h2 id="anchor-x">X</h2><a href="#anchor-nowhere">Go</a>` }], { fontItemIds: ["font_1"] }));
    const w1 = state(id).versions.at(-1)!.warnings;
    expect(w1.join("\n")).toContain("has no target");
    expect(w1.join("\n")).toContain("font Testa has no font files");
    const link = /<a data-stash-id="(s[0-9a-z]+)"/.exec(page(id, 1))![1]!;
    const out = await editSiteRev(sc, id, { rev: 1, edits: [{ op: "attr", page: "index", stashId: link, name: "href", value: "#anchor-x" }] }, deps());
    expect(out.version.warnings.join("\n")).not.toContain("has no target");
    expect(out.version.warnings.join("\n")).toContain("font Testa has no font files");
  });
});

describe("fix-N2: two refs that resolve to one file both keep their scrub fallback", () => {
  const film = (item: string) => `<section data-sc-act="scrub" data-sc-span="3"><div data-sc-stage class="sc-stage"><video data-sc-scrub muted playsinline src="stash:${item}"></video><p data-sc-cue="0.2">Scroll ${item}</p></div></section>`;
  const failing = deps({
    encodeScrub: async () => {
      throw new ScrubEncodeError("no ffmpeg");
    },
  });

  it("both failed refs are recorded; with one section replaced by text the warning stays while the other still uses the raw file", async () => {
    lib.files.vid_2 = lib.files.vid_1!;
    try {
      const id = await built(onePage([{ key: "one", name: "One", html: film("vid_1") }, { key: "two", name: "Two", html: film("vid_2") }], { mode: "scroll" } as never), failing);
      const prov = JSON.parse(readFileSync(join(makePath(id, "site/r1").abs, "provenance.json"), "utf8")) as { scrubFallback?: string[] };
      expect([...(prov.scrubFallback ?? [])].sort()).toEqual(["vid_1#", "vid_2#"]);
      const out = await rebuildSectionRev(sc, id, { rev: 1, key: "two", html: "<p>No film</p>" }, failing);
      expect(page(id, 2)).toContain(`src="media/${mediaFileName({ itemId: "vid_1", part: null }, lib.files.vid_1!)}"`);
      expect(out.version.warnings).toContain(SCRUB_FALLBACK_WARNING);
    } finally {
      delete lib.files.vid_2;
    }
  });
});

describe("fix-W6: an authorized missing bound scrub file is encoded again like a new binding", () => {
  it("Build again with the item allowed: the encoder runs once and the page uses the scrub encode", async () => {
    const film = `<section data-sc-act="scrub" data-sc-span="3"><div data-sc-stage class="sc-stage"><img class="sc-stage__poster" src="stash:vid_1" alt=""><video data-sc-scrub muted playsinline src="stash:vid_1"></video></div></section>`;
    const id = await built(onePage([{ key: "film", name: "Film", html: film }], { mode: "scroll" } as never));
    const ref = { itemId: "vid_1", part: null };
    const encoded = `media/${mediaFileName(ref, join(src, "scrub.mp4"))}`;
    expect(page(id, 1)).toContain(`src="${encoded}"`);
    rmSync(join(mediaDir(id), encoded.slice("media/".length)));
    encodes = 0;
    const out = await buildSiteRev(sc, id, state(id).spec!, { expectRev: 1, deps: deps({ authorized: ["vid_1"] }) });
    expect(out.version.rev).toBe(2);
    expect(encodes).toBe(1);
    expect(page(id, 2)).toContain(`src="${encoded}"`);
    expect(page(id, 2)).not.toContain(`src="media/${mediaFileName(ref, lib.files.vid_1!)}"`);
  });
});

describe("fix-W8: anchor stays in the stored spec and provenance, never in a response", () => {
  it("GET state and a new build's write response parse with the a12716a schema (fixture copy of its site.ts)", async () => {
    const id = newMake();
    const res = await buildRoute.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: SPEC, expectRev: 0 })), ctx(id));
    expect(res.status).toBe(200);
    const written = await body(res);
    expect(OldWriteSchema.safeParse(written).error?.issues).toBeUndefined();
    const got = await stateRoute.GET(new Request(`${BASE}/x`, { headers: H }), ctx(id));
    expect(OldStateSchema.safeParse(await got.json()).error?.issues).toBeUndefined();
    // Stored: the anchor the wrapped section took.
    const stored = new MakeStore(store()).get(id)!.spec as Spec;
    expect(JSON.stringify(stored)).toContain(`"anchor":"work"`);
    expect(readFileSync(join(makePath(id, "site/r1").abs, "provenance.json"), "utf8")).toContain(`"anchor":"work"`);
  });

  it("the public build request stays strict: a spec that carries anchor is a 400", async () => {
    const id = newMake();
    const withAnchor = { ...SPEC, pages: [{ ...SPEC.pages[0]!, sections: [{ ...SPEC.pages[0]!.sections[1]!, anchor: "work" }] }, SPEC.pages[1]] };
    const res = await buildRoute.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: withAnchor, expectRev: 0 })), ctx(id));
    expect(res.status).toBe(400);
  });
});

describe("fix-EDIT: the edit route checks the run's liveness unconditionally", () => {
  it("a dead run header is 403 even when the edit needs no authorization", async () => {
    const id = await built();
    const res = await editRoute.POST(new Request(`${BASE}/x`, json({ rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(page(id, 1), "h1", "Hello there"), text: "x" }] }, { "x-stash-agent-run": "r_" + "d".repeat(32) })), ctx(id));
    expect(res.status).toBe(403);
    expect(state(id).rev).toBe(1);
  });
});

describe("fix-D4: generated wrappers are refused (decision 4)", () => {
  it("the generated header, footer and section wrappers answer 400 wrapper", async () => {
    const id = await built();
    const v1 = page(id, 1);
    const wrappers = [/<header data-stash-id="(s[0-9a-z]+)">/, /<footer data-stash-id="(s[0-9a-z]+)">/, /<section data-stash-id="(s[0-9a-z]+)" data-stash-section="work"/].map((re) => re.exec(v1)![1]!);
    for (const stashId of wrappers)
      await expect(editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId, text: "x" }] }, deps())).rejects.toMatchObject({ status: 400, extra: { code: "wrapper" } });
    expect(state(id).rev).toBe(1);
  });
});

describe("fix-D12: a restored rev has the files and bindings of the rev it restores (decision 12)", () => {
  it("pages, styles.css and provenance bindings equal r1's", async () => {
    const id = await built();
    await editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(page(id, 1), "h1", "Hello there"), text: "Edited" }] }, deps());
    await restoreSiteRev(sc, id, { rev: 2, restoreRev: 1 }, deps());
    const r1 = makePath(id, "site/r1").abs;
    const r3 = makePath(id, "site/r3").abs;
    for (const f of ["index.html", "about.html", "styles.css"]) expect(readFileSync(join(r3, f), "utf8"), f).toBe(readFileSync(join(r1, f), "utf8"));
    const bindings = (d: string) => (JSON.parse(readFileSync(join(d, "provenance.json"), "utf8")) as { bindings: unknown }).bindings;
    expect(bindings(r3)).toEqual(bindings(r1));
    expect(bindings(r1)).toBeTruthy();
  });
});

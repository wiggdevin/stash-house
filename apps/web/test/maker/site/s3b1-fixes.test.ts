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
  media: existsSync(mediaDir(id)) ? readdirSync(mediaDir(id)).sort() : null,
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

const sharedFragments = (html: string) => [/<header\b[\s\S]*?<\/header>/.exec(html)?.[0], /<footer\b[\s\S]*?<\/footer>/.exec(html)?.[0]];

describe("S3b-2a structural transactions", () => {
  it("2a-1/13: two insertions preserve survivor bytes and rebuild from bindings", async () => {
    const { changeSiteRev } = await import("@/maker/site/service");
    const { sectionRange, buildSite } = await import("@stash/maker/site");
    const id = await built();
    const result = await changeSiteRev(sc, id, {
      expectRev: 1, ops: [
        { op: "insert", page: "index", name: "Work", html: "<section><h2>New work</h2></section>", position: { before: "work" } },
        { op: "insert", page: "index", html: "<p>Pricing</p>", position: { after: "hero" } },
      ]
    }, deps());
    expect(result.version.rev).toBe(2);
    expect(result.state.spec!.pages[0]!.sections.map(s => s.key)).toEqual(["hero", "section", "work-2", "work"]);
    const fragment = (html: string, key: string) => { const range = sectionRange(html, key)!; return html.slice(range.start, range.end); };
    for (const key of ["hero", "work"]) expect(fragment(page(id, 2), key)).toBe(fragment(page(id, 1), key));
    expect(page(id, 2, "about.html")).toBe(page(id, 1, "about.html"));
    expect(sharedFragments(page(id, 2))).toEqual(sharedFragments(page(id, 1)));
    expect(fragment(page(id, 2), "work-2")).toContain('id="work-2"');
    const ids = [...page(id, 2).matchAll(/data-stash-id="([^"]+)"/g)].map(m => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
    const prov = JSON.parse(page(id, 2, "provenance.json"));
    const out = join(dir, id + "-clean");
    await buildSite({ spec: prov.spec, bindings: prov.bindings, outDir: out, mediaDir: mediaDir(id), resolveMedia: () => { throw Error("unexpected resolver"); }, fonts: [], defaultFont: null });
    const normalize = (s: string) => s.replace(/data-stash-id="[^"]+"/g, 'data-stash-id="normalized"');
    for (const file of ["index.html", "about.html"]) expect(normalize(page(id, 2, file))).toBe(normalize(readFileSync(join(out, file), "utf8")));
    expect(page(id, 2, "styles.css")).toBe(readFileSync(join(out, "styles.css"), "utf8"));
    await buildSiteRev(sc, id, result.state.spec!, { expectRev: 2, deps: deps() });
    for (const file of ["index.html", "about.html"]) expect(normalize(page(id, 3, file))).toBe(normalize(page(id, 2, file)));
    expect(page(id, 3, "styles.css")).toBe(page(id, 2, "styles.css"));
  });
});

describe("S3b-2a done checks", () => {
  type Op = import("@stash/schema").SiteWriteOp;
  const change = async (id: string, ops: Op[], d = deps(), rev = state(id).rev) => {
    const { changeSiteRev } = await import("@/maker/site/service");
    return changeSiteRev(sc, id, { expectRev: rev, ops }, d);
  };
  const route = async (id: string, input: unknown, headers = {}) => {
    const { POST } = await import("@/app/api/makes/[makeId]/site/change/route");
    return POST(new Request(BASE + "/x", json(input, headers)), ctx(id));
  };
  const insert = (html = "<p>New</p>", position: import("@stash/schema").SitePosition = { at: "end" }): Op => ({ op: "insert", page: "index", html, position });
  const move = (key: string, position: import("@stash/schema").SitePosition): Op => ({ op: "move", key, position });
  const remove = (key: string): Op => ({ op: "remove_section", key });
  const text = (id: string, value: string, page = "index"): Op => ({ op: "text", page, stashId: id, text: value });
  const del = (id: string, page = "index"): Op => ({ op: "remove_element", page, stashId: id });
  const complete = (id: string) => ({
    ...snapshot(id), files: state(id).versions.flatMap(v => [...v.pages.map(p => p.file), "styles.css"].map(f => page(id, v.rev, f))),
    mediaBytes: existsSync(mediaDir(id)) ? readdirSync(mediaDir(id)).sort().map(f => readFileSync(join(mediaDir(id), f)).toString("base64")) : null,
  });
  async function refuse(id: string, ops: Op[], expected: object, d = deps()) {
    const before = complete(id);
    await expect(change(id, ops, d)).rejects.toMatchObject(expected);
    expect(complete(id)).toEqual(before);
  }
  const clean = async (id: string, rev = state(id).rev) => {
    const { buildSite } = await import("@stash/maker/site");
    const prov = JSON.parse(page(id, rev, "provenance.json"));
    const out = join(dir, id + "-proof-" + rev);
    const draw = await buildSite({ spec: prov.spec, bindings: prov.bindings, outDir: out, mediaDir: mediaDir(id), resolveMedia: () => { throw Error("unexpected unbound media"); }, fonts: [], defaultFont: null });
    const norm = (s: string) => s.replace(/data-stash-id="[^"]+"/g, 'data-stash-id="normalized"');
    for (const p of draw.pages) expect(norm(readFileSync(join(out, p.file), "utf8")), p.file).toBe(norm(page(id, rev, p.file)));
    expect(readFileSync(join(out, "styles.css"), "utf8")).toBe(page(id, rev, "styles.css"));
  };
  const part = async (id: string, rev: number, key: string, file = "index.html") => {
    const { sectionRange } = await import("@stash/maker/site");
    const html = page(id, rev, file), r = sectionRange(html, key)!;
    return html.slice(r.start, r.end);
  };
  const two = { ...SPEC, pages: [{ ...SPEC.pages[0]!, sections: [...SPEC.pages[0]!.sections, { key: "quote", name: "Quote", html: "<p>Quote</p>" }] }, SPEC.pages[1]!] };

  it("2a-2/3: remove and move preserve keyed fragments and derive newly dead link warnings at the cap", async () => {
    const fill = (name: string) => ({ key: name, name, html: Array.from({ length: 30 }, (_, k) => `<x-t${k}>x</x-t${k}>`).join("") });
    const id = await built({
      ...two, header: { html: '<nav><a href="index">Home</a><a href="about">About</a><a href="index#work">Work nav</a></nav>' }, pages: [
        { ...two.pages[0]!, sections: [...two.pages[0]!.sections, fill("fill-a"), fill("fill-b"), { key: "link", name: "Link", html: '<a href="#work">Local work</a>' }] },
        { ...two.pages[1]!, sections: [...two.pages[1]!.sections, { key: "remote", name: "Remote", html: '<a href="index#work">Cross page</a>' }] },
      ]
    });
    const heading = idOf(page(id, 1), "h1", "Hello there");
    await editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId: heading, text: "Prior edit" }] }, deps());
    const moveOut = await change(id, [move("work", { after: "quote" })]);
    expect(moveOut.state.spec!.pages[0]!.sections.map(s => s.key).slice(0, 3)).toEqual(["hero", "quote", "work"]);
    for (const key of ["hero", "quote", "work", "fill-a", "fill-b", "link"]) expect(await part(id, 3, key)).toBe(await part(id, 2, key));
    expect(page(id, 3, "about.html")).toBe(page(id, 2, "about.html"));
    expect(sharedFragments(page(id, 3))).toEqual(sharedFragments(page(id, 2)));
    await clean(id);
    const noop = complete(id);
    expect((await change(id, [move("work", { after: "quote" }), move("work", { before: "work" })])).unchanged).toBe(true);
    expect(complete(id)).toEqual(noop);
    const removed = await change(id, [remove("work")]);
    expect(removed.version.warnings).toEqual(expect.arrayContaining(['page "index": link #work has no target', 'page "index": link index.html#work has no target', 'page "about": link index.html#work has no target', expect.stringContaining("warnings omitted")]));
    expect(removed.version.warnings).toHaveLength(50);
    expect(page(id, 4, "about.html")).toBe(page(id, 3, "about.html"));
    expect(sharedFragments(page(id, 4))).toEqual(sharedFragments(page(id, 3)));
    for (const key of ["hero", "quote", "fill-a", "fill-b", "link"]) expect(await part(id, 4, key)).toBe(await part(id, 3, key));
    await clean(id);
    const target = await change(id, [{ op: "insert", page: "index", name: "Work", html: "<p>Restored target</p>", position: { after: "hero" } }]);
    expect(target.version.warnings.some(w => w.includes("has no target"))).toBe(false);
    await clean(id);
    const repaired = await change(id, [remove("link"), remove("work")]);
    expect(repaired.version.warnings).not.toContain('page "index": link #work has no target');
    await clean(id);
    const self = await built(onePage([{ key: "a", name: "A", html: '<p id="anchor-a">Target</p><a href="#anchor-a">Only link</a>' }, { key: "b", name: "B", html: "<p>Keep</p>" }]));
    const dropped = await change(self, [remove("a")]);
    expect(dropped.version.warnings.some(w => w.includes("has no target"))).toBe(false); await clean(self);
  });

  it("2a-4: remove void, nested and repeated elements without shifting kept ids; shared aliases across pages", async () => {
    const id = await built({ ...two, header: { html: '<nav><a href="index">Home</a><a href="about">About</a><p>Remove header</p></nav>' }, footer: { html: '<footer><p>Keep footer</p><p>Remove footer</p></footer>' }, pages: [{ ...two.pages[0]!, sections: [{ key: "hero", name: "Hero", html: '<section><img src="https://invalid.test/x"><p>Repeat</p><div><p>Nested</p></div><p>Repeat</p><img src="stash:img_1" alt="Void"><p>End</p></section>' }, ...two.pages[0]!.sections.slice(1)] }, two.pages[1]!] });
    const old = page(id, 1), other = page(id, 1, "about.html");
    const repeats = [...old.matchAll(/<p data-stash-id="([^"]+)">Repeat<\/p>/g)].map(m => m[1]!);
    const nested = /<div data-stash-id="([^"]+)"><p data-stash-id="([^"]+)">Nested<\/p><\/div>/.exec(old)!;
    const img = /<img data-stash-id="([^"]+)"[^>]*alt="Void"/.exec(old)![1]!;
    const wrapper = /<section data-stash-id="([^"]+)" data-stash-section="work"/.exec(old)![1]!;
    await refuse(id, [del(wrapper)], { status: 400, extra: { code: "wrapper", opIndex: 0 } });
    const sharedWrapper = /<header data-stash-id="([^"]+)">/.exec(old)![1]!;
    await refuse(id, [del(sharedWrapper)], { status: 400, message: expect.stringContaining("select an element inside it"), extra: { code: "wrapper", opIndex: 0 } });
    const root = /<section data-stash-section="hero" data-stash-id="([^"]+)"/.exec(old)![1]!;
    await refuse(id, [del(root)], { status: 422 });
    await change(id, [del(repeats[0]!), del(nested[1]!), del(img), del(idOf(other, "p", "Remove header"), "about"), del(idOf(old, "p", "Remove footer"))]);
    const next = page(id, 2), nextOther = page(id, 2, "about.html");
    expect(next).toContain(`<p data-stash-id="${repeats[1]}">Repeat</p>`);
    expect(next).not.toContain(`data-stash-id="${repeats[0]}"`);
    for (const token of [nested[1], nested[2], img]) expect(next).not.toContain(`data-stash-id="${token}"`);
    for (const [before, after] of [[old, next], [other, nextOther]] as const) {
      expect(after).not.toContain("Remove header"); expect(after).not.toContain("Remove footer");
      for (const [tag, label] of [["a", "Home"], ["a", "About"], ["p", "Keep footer"]]) expect(idOf(after, tag!, label!)).toBe(idOf(before, tag!, label!));
      expect(after.match(/aria-current="page"/g)).toHaveLength(1);
    }
    expect(next).toMatch(/href="index.html" aria-current="page">Home/);
    expect(nextOther).toMatch(/href="about.html" aria-current="page">About/);
    await clean(id);
  });

  it("2a-4: repaired source and cap-hidden successor refuse instead of relabeling nodes", async () => {
    const id = await built(onePage([{ key: "a", name: "A", html: '<table><p>Moved</p><tr><td>cell</td></tr></table><p>Keep</p>' }, { key: "b", name: "B", html: "<p>B</p>" }]));
    await refuse(id, [del(idOf(page(id, 1), "p", "Moved"))], { status: 400, extra: { code: "ambiguous", opIndex: 0 } });
    const many = await built(onePage([{ key: "a", name: "A", html: '<p>First</p>' + "<br>".repeat(5998) + "<p>Hidden</p>" }, { key: "b", name: "B", html: "<p>B</p>" }]));
    expect(page(many, 1)).not.toContain("Hidden");
    await refuse(many, [del(idOf(page(many, 1), "p", "First"))], { status: 422, extra: { code: "structure" } });
    const repair = await built(onePage([{ key: "a", name: "A", html: "<p>Lead</p><b>1<p>2</b>3</p><p>Tail</p>" }]));
    for (const m of page(repair, 1).matchAll(/<b data-stash-id="([^"]+)">[^<]*<\/b>/g)) await refuse(repair, [del(m[1]!)], { status: 400, extra: { code: "ambiguous", opIndex: 0 } });
    const shared = await built({ ...two, header: { html: "<header><p>Keep</p></header><p>Remove</p>" } });
    await refuse(shared, [del(idOf(page(shared, 1), "p", "Remove"))], { status: 422, extra: { code: "structure" } });
  });

  it("2a-5/6: ordered mixed operations, invalidation, shared last-wins and net no-op", async () => {
    const id = await built(two); const base = page(id, 1); const h = idOf(base, "h1", "Hello there");
    const good = await change(id, [text(h, "Edited"), insert("<p>Price</p>", { before: "quote" }), remove("quote")]);
    expect(good.version).toMatchObject({ rev: 2, kind: "edit", note: "Changed text, insert, remove_section" });
    expect(page(id, 2)).toContain(">Edited<");
    await clean(id);
    await refuse(id, [move("hero", { at: "end" }), text(h, "Moved"), remove("missing")], { status: 404, extra: { opIndex: 2 } });
    await refuse(id, [remove("hero"), text(h, "Too late")], { status: 404, extra: { opIndex: 1 } });
    await refuse(id, [remove("hero"), insert("<p>Late</p>", { after: "hero" })], { status: 404, extra: { opIndex: 1 } });
    await refuse(id, [{ op: "section", key: "hero", html: "<p>Replacement</p>" }, text(h, "Too late")], { status: 404, extra: { opIndex: 1 } });
    const reversed = await change(id, [move("hero", { at: "end" }), text(h, "Moved")]);
    expect(reversed.version.rev).toBe(3); expect(page(id, 3)).toContain(`data-stash-id="${h}"`); await clean(id);
    const before = complete(id);
    expect((await change(id, [move("hero", { at: "start" }), move("hero", { at: "end" })])).unchanged).toBe(true);
    expect(complete(id)).toEqual(before);
    const a = idOf(page(id, 3), "a", "Home"), b = idOf(page(id, 3, "about.html"), "a", "Home");
    await change(id, [text(a, "Early"), text(b, "Final", "about"), { op: "attr", page: "index", stashId: a, name: "href", value: "#old" }, { op: "attr", page: "about", stashId: b, name: "href", value: "about" }, text(h, "Superseded"), { op: "section", key: "hero", html: "<p>Replacement</p>" }]);
    expect(page(id, 4)).toContain(">Final<"); expect(page(id, 4, "about.html")).toContain(">Final<"); expect(page(id, 4)).not.toContain("Superseded"); expect(page(id, 4)).toMatch(/href="about.html">Final/); expect(page(id, 4, "about.html")).toMatch(/href="about.html" aria-current="page">Final/); await clean(id);
    const nest = await built(onePage([{ key: "a", name: "A", html: "<section><div><p>Child</p></div><p>Keep</p></section>" }]));
    const n = page(nest, 1), parent = /<div data-stash-id="([^"]+)"><p/.exec(n)![1]!, child = idOf(n, "p", "Child");
    await refuse(nest, [del(parent), del(child)], { status: 404, extra: { opIndex: 1 } });
    await change(nest, [text(child, "Superseded"), del(child), del(parent)]); expect(page(nest, 2)).not.toContain("Child"); await clean(nest);
  });

  it("2a-11: labels are earlier, unique, same-page positions only and errors name indexed issues", async () => {
    const id = await built(two);
    const a = { ...insert("<p>First</p>", { before: "work" }), label: "work" } as Op;
    const b = insert("<p>Second</p>", { afterLabel: "work" });
    await change(id, [a, b]);
    expect(state(id).spec!.pages[0]!.sections.map(s => s.key)).toEqual(["hero", "section", "section-2", "work", "quote"]);
    await clean(id);
    const before = complete(id);
    for (const ops of [[a, a], [b], [b, a], [a, { ...b, page: "about" }]]) {
      const res = await route(id, { expectRev: 2, ops }); expect(res.status).toBeGreaterThanOrEqual(400);
      expect((await body(res)).opIndex).toBe(ops.length === 1 || ops[0] === b ? 0 : 1); expect(complete(id)).toEqual(before);
    }
    const bad = await route(id, { expectRev: 2, ops: [a, b, { ...b, position: { at: "end", after: "work" } }] });
    expect(bad.status).toBe(400); expect(await body(bad)).toMatchObject({ opIndex: 2, error: expect.stringContaining("2"), detail: expect.arrayContaining([expect.objectContaining({ path: ["ops", 2, "position"] })]) });
    const oldBad = await sectionRoute.POST(new Request(BASE + "/x", json({ rev: 2, key: "missing", html: "<p>Bad</p>" })), ctx(id));
    expect(oldBad.status).toBe(404); expect(await body(oldBad)).not.toHaveProperty("opIndex");
    const third = await route(id, { expectRev: 2, ops: [a, b, remove("missing")] });
    expect(third.status).toBe(404); expect(await body(third)).toMatchObject({ opIndex: 2, error: expect.stringContaining("2") });
    const stale = await route(id, { expectRev: 1, ops: [a] }); expect(stale.status).toBe(409); expect(await body(stale)).toMatchObject({ opIndex: null, rev: 2 });
    expect(complete(id)).toEqual(before);
  });

  it("2a-14: dedupe transfer and increased duplicates refuse even with an edit in the survivor", async () => {
    const id = await built(onePage([{ key: "a", name: "A", html: '<p id="anchor-dup">A</p>' }, { key: "b", name: "B", html: '<p id="anchor-dup">B</p>' }, { key: "c", name: "C", html: '<p id="anchor-unique">C</p>' }]));
    await refuse(id, [move("a", { after: "b" })], { status: 422, extra: { code: "structure" } });
    await refuse(id, [remove("a"), text(idOf(page(id, 1), "p", "B"), "Changed")], { status: 422, extra: { code: "structure" } });
    await refuse(id, [insert('<p id="anchor-dup">Collision</p><img src="stash:img_2">')], { status: 422, extra: { code: "collision" } });
    await change(id, [move("c", { at: "start" })]);
    for (const key of ["a", "b", "c"]) expect(await part(id, 2, key)).toBe(await part(id, 1, key)); await clean(id);
  });

  it("2a-16: strict bounds, last section cannot be removed before insertion, final cap succeeds", async () => {
    const id = await built({ ...SPEC, pages: [{ ...SPEC.pages[0]!, sections: Array.from({ length: 22 }, (_, i) => ({ key: `x-${i}`, name: `X ${i}`, html: "<p>Hi</p>" })) }] });
    const before = complete(id), oldReads = reads(), oldEncodes = encodes;
    await refuse(id, [insert('<img src="stash:img_2">')], { status: 422, extra: { code: "invalid_spec", opIndex: null } });
    expect(reads()).toBe(oldReads); expect(encodes).toBe(oldEncodes);
    for (const ops of [[], Array(51).fill(insert()), [insert("x".repeat(40001))], Array(30).fill(insert("x".repeat(40000)))]) {
      const res = await route(id, { expectRev: 1, ops }); expect(res.status).toBe(400); expect(complete(id)).toEqual(before);
    }
    await change(id, [insert(), remove("x-0")]); expect(state(id).spec!.pages[0]!.sections).toHaveLength(22); await clean(id);
    const single = await built(onePage([{ key: "a", name: "A", html: "<p>Only</p>" }]));
    await refuse(single, [remove("a"), insert()], { status: 400, extra: { opIndex: 0 } });
    await change(single, [insert(), remove("a")]); await clean(single);
  });

  it("2a-17: pinned batch races old write/build/restore; stale, source and missing rev refuse", async () => {
    for (const opponent of ["edit", "build", "restore"] as const) {
      const id = await built(two);
      await editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(page(id, 1), "p", "Quote"), text: "Edited quote" }] }, deps());
      const beforeRace = complete(id);
      const p = change(id, [insert()], deps(), 2);
      const q = opponent === "edit" ? editSiteRev(sc, id, { rev: 2, edits: [{ op: "text", page: "index", stashId: idOf(page(id, 2), "p", "Edited quote"), text: "Other" }] }, deps()) : opponent === "build" ? buildSiteRev(sc, id, two, { expectRev: 2, deps: deps() }) : restoreSiteRev(sc, id, { rev: 2, restoreRev: 1 }, deps());
      const results = await Promise.allSettled([p, q]);
      expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
      expect(results.find(r => r.status === "rejected")).toMatchObject({ reason: { status: 409, extra: { rev: 3 } } });
      expect(state(id).rev).toBe(3); await clean(id);
      const before = complete(id);
      expect(before.site).toEqual([...beforeRace.site, "r3"].sort());
      expect(before.media).toEqual(beforeRace.media);
      expect(before.provenance.slice(0,2)).toEqual(beforeRace.provenance);
      for (const req of [{ ops: [insert()] }, { expectRev: 0, ops: [insert()] }, { expectRev: 3, ops: [insert()], source: "canvas" }]) expect((await route(id, req)).status).toBe(400);
      expect(complete(id)).toEqual(before);
    }
    const canvas = newMake(); await buildSiteRev(sc, canvas, two, { expectRev: 0, source: "canvas", deps: deps() });
    await change(canvas, [move("hero", { at: "end" })]); await clean(canvas);
  });

  it("2a-5: final media slots are authorized up front, replaced/discarded markup is never read", async () => {
    const id = await built(onePage([{ key: "a", name: "A", html: '<p>A</p><img src="stash:vid_1">' }, { key: "b", name: "B", html: "<p>B</p>" }]));
    const run = "r_" + "ab".repeat(16);
    live(run, ["img_2", "img_3"]);
    const agent = { "x-stash-agent-run": run };
    try {
      const before = complete(id); lib.reads.length = 0;
      const unauthorized = await route(id, { expectRev: 1, ops: [insert('<img src="stash:img_2">'), { op: "section", key: "b", html: '<video src="stash:vid_1"></video>' }] }, agent);
      expect(unauthorized.status).toBe(403); expect(lib.reads).toEqual([]); expect(complete(id)).toEqual(before);
      const result = await route(id, { expectRev: 1, ops: [{ op: "section", key: "b", html: '<img src="stash:never-read">' }, insert('<img src="stash:img_2">'), { op: "section", key: "b", html: '<img src="stash:img_3">' }] }, agent);
      expect(result.status).toBe(200);
      expect(new Set(lib.reads.map(r => r.itemId))).toEqual(new Set(["img_2", "img_3"]));
      expect(OldWriteSchema.safeParse(await result.json()).success).toBe(true); await clean(id);
      const dead = await route(id, { expectRev: 2, ops: [move("a", { at: "start" })] }, { "x-stash-agent-run": "r_" + "ff".repeat(16) });
      expect(dead.status).toBe(403);
      const after = complete(id), readCount = reads();
      const currentRun = agentGlobals().runs.get(run)!;
      currentRun.refreshSources = async () => { currentRun.sourceItemIds.add("img_4"); currentRun.closed = true; };
      const ended = await route(id, { expectRev: 2, ops: [insert('<img src="stash:img_4">')] }, agent);
      expect(ended.status).toBe(403); expect(reads()).toBe(readCount); expect(complete(id)).toEqual(after);
    } finally { agentGlobals().runs.delete(run); }
  });

  it("2a-5: media cap counts final exact uses and missing removed bindings need no rebind", async () => {
    const images = Array.from({ length: 59 }, (_, i) => `<img src="stash:img_${i + 1}">`).join("");
    const id = await built(onePage([{ key: "a", name: "A", html: images }, { key: "b", name: "B", html: '<img src="stash:img_60">' }]));
    await refuse(id, [insert('<img src="stash:img_61">')], { status: 422 });
    await refuse(id, [remove("b"), insert('<img src="stash:img_61"><img src="stash:img_62">')], { status: 422 });
    const oldProv = page(id, 1, "provenance.json"), oldMedia = readdirSync(mediaDir(id));
    await change(id, [remove("b"), insert('<img src="stash:img_61"><img src="stash:img_61">')]);
    expect(page(id, 1, "provenance.json")).toBe(oldProv); expect(readdirSync(mediaDir(id))).toEqual(expect.arrayContaining(oldMedia));
    const newBindings = JSON.parse(page(id, 2, "provenance.json")).bindings.media;
    expect(Object.keys(newBindings)).toHaveLength(60); await clean(id);
    const lost = Object.values(newBindings).find(v => typeof v === "string" && page(id, 2).includes(String(v)) && page(id, 2).includes(`src="media/${v}"`)) as string;
    // Drop all uses of the old 59-image section, including its missing bound file.
    rmSync(join(mediaDir(id), lost));
    const calls = reads();
    await change(id, [remove("a")], deps({ authorized: [] }));
    expect(reads()).toBe(calls); await clean(id);
  });

  it("2a-10: scroll insert binds encoded video and poster; move/remove preserve them; W6 missing video rebind", async () => {
    const film = '<section data-sc-act="scrub" data-sc-span="3"><div data-sc-stage class="sc-stage"><img class="sc-stage__poster" src="stash:vid_1"><video data-sc-scrub muted playsinline src="stash:vid_1"></video></div></section>';
    const id = await built(onePage([{ key: "a", name: "A", html: "<p>A</p>" }, { key: "b", name: "B", html: "<p>B</p>" }], { mode: "scroll" } as never));
    encodes = 0; await change(id, [insert(film)]); expect(encodes).toBe(1);
    const encoded = mediaFileName({ itemId: "vid_1", part: null }, join(src, "scrub.mp4"));
    const poster = mediaFileName({ itemId: "vid_1", part: null }, join(src, "scrub-poster.jpg"));
    expect(page(id, 2)).toContain(`src="media/${encoded}"`); expect(page(id, 2)).toContain(`src="media/${poster}"`); await clean(id);
    await buildSiteRev(sc, id, state(id).spec!, { expectRev: 2, deps: deps() }); expect(encodes).toBe(1); await clean(id);
    await change(id, [move("b", { at: "start" }), remove("a")]); expect(encodes).toBe(1); await clean(id);
    rmSync(join(mediaDir(id), encoded));
    await refuse(id, [move("b", { at: "end" })], { status: 409, extra: { code: "media_missing", opIndex: null } });
    await change(id, [move("b", { at: "end" })], deps({ authorized: ["vid_1"] })); expect(encodes).toBe(2); expect(existsSync(join(mediaDir(id), encoded))).toBe(true); await clean(id);
    await change(id, [remove("section")]); expect(encodes).toBe(2); expect(existsSync(join(mediaDir(id), encoded))).toBe(true); expect(existsSync(join(mediaDir(id), poster))).toBe(true); await clean(id);
    const cap = await built(onePage(Array.from({ length: 24 }, (_, i) => ({ key: `k-${i}`, name: "X", html: "<p>X</p>" })), { mode: "scroll" } as never));
    const oldReads = reads(); await refuse(cap, [insert(film)], { status: 422 }); expect(encodes).toBe(2); expect(reads()).toBe(oldReads);
  });

  it("2a-15: batch counts once, old routes count, restore follows copied rev, old public schema parses", async () => {
    const id = await built(two);
    const batch = await route(id, { expectRev: 1, ops: [text(idOf(page(id, 1), "h1", "Hello there"), "First"), insert(), move("quote", { at: "start" })] });
    expect(batch.status).toBe(200); expect(OldWriteSchema.safeParse(await batch.json()).success).toBe(true); await clean(id);
    const get = await stateRoute.GET(new Request(BASE + "/x", { headers: H }), ctx(id)); expect(OldStateSchema.safeParse(await get.json()).success).toBe(true);
    const old = await editRoute.POST(new Request(BASE + "/x", json({ rev: 2, edits: [{ op: "text", page: "index", stashId: idOf(page(id, 2), "h1", "First"), text: "Second" }] })), ctx(id));
    expect(old.status).toBe(200); expect(OldWriteSchema.safeParse(await old.json()).success).toBe(true); await clean(id);
    const sec = await sectionRoute.POST(new Request(BASE + "/x", json({ rev: 3, key: "quote", html: "<p>Different quote</p>" })), ctx(id)); expect(sec.status).toBe(200); await clean(id);
    expect(editsSinceBuild(state(id))).toBe(3);
    await refuse(id, [remove("bogus")], { status: 404 }); const before = complete(id); expect((await change(id, [move("quote", { at: "start" })])).unchanged).toBe(true); expect(complete(id)).toEqual(before);
    const restore = await restoreSiteRev(sc, id, { rev: 4, restoreRev: 2 }, deps()); expect(OldWriteSchema.safeParse(restore).success).toBe(true); expect(editsSinceBuild(state(id))).toBe(1); await clean(id);
    await expect(buildSiteRev(sc, id, two, { expectRev: 5, agent: true, deps: deps() })).rejects.toMatchObject({ status: 409, extra: { code: "has_targeted_changes" } });
    expect(state(id).rev).toBe(5);
    for (let rev = 5; rev < 7; rev++) { const r = await buildSiteRev(sc, id, state(id).spec!, { expectRev: rev, agent: true, deps: deps() }); expect(OldWriteSchema.safeParse(r).success).toBe(true); await clean(id); }
    expect(editsSinceBuild(state(id))).toBe(0);
  });

  it("2a-15: history count fails closed for missing current, bad restore predecessor and traversal cap", async () => {
    const { targetedChangesSinceBuild } = await import("@stash/schema");
    expect(targetedChangesSinceBuild([], 2)).toBeNull();
    for (const fromRev of [null, 2, 3]) expect(targetedChangesSinceBuild([{ rev: 2, kind: "restore", fromRev }], 2)).toBeNull();
    expect(targetedChangesSinceBuild(Array.from({ length: 501 }, (_, i) => ({ rev: i + 1, kind: i === 0 ? "build" : "edit", fromRev: null })), 501)).toBeNull();
    const id = await built(two);
    commitMakeVersion(store(), { makeId: id, expectRev: 1, kind: "restore", json: r => ({ ...state(id).versions[0], rev: r, kind: "restore", fromRev: r }) });
    expect(editsSinceBuild(state(id))).toBeNull();
    await expect(buildSiteRev(sc, id, { ...two, title: "Different" }, { expectRev: 2, agent: true, deps: deps() })).rejects.toMatchObject({ status: 409, extra: { code: "history_incomplete" } });
    expect(state(id).rev).toBe(2);
  });


  function loadLegacy(name: string): string {
    const root = join(import.meta.dirname, "fixtures", "s3b1-legacy", name);
    const fixture = JSON.parse(readFileSync(join(root, "make.json"), "utf8"));
    const versions = JSON.parse(readFileSync(join(root, "versions.json"), "utf8")) as { rev: number; kind: string; json: unknown ;}[];
    const id = newMake();
    versions.forEach((v, i) => commitMakeVersion(store(), { makeId: id, expectRev: v.rev - 1, kind: v.kind, json: () => v.json, patch: { spec: i === versions.length - 1 ? fixture.spec : fixture.specs[i] ?? fixture.spec, madeFrom: fixture.madeFrom } }));
    cpSync(join(root, "site"), makePath(id, "site").abs, { recursive: true });
    return id;
  }

  it("2a-8/13: every new kind verifies legacy base; unkeyed refuses, keyed canvas keeps its actual legacy anchor", async () => {
    for (const op of [insert(), remove("work"), move("work", { at: "start" }), del("s0001")]) {
      const id = loadLegacy("old-header-edit");
      const old = complete(id);
      await expect(change(id, [op])).rejects.toMatchObject({ status: 409, extra: { code: "needs_rebuild", opIndex: null } });
      expect(complete(id)).toEqual(old);
    }
    const lift = loadLegacy("old-edit");
    await change(lift, [insert("<p>New</p>", { after: "hero" })]); expect(page(lift, 3)).toContain("Hello edited"); expect(page(lift, 3, "about.html")).toContain("We are a small team."); await clean(lift);
    const legacy = loadLegacy("old-canvas");
    const old = complete(legacy);
    for (const op of [insert(), remove("work"), move("work", { at: "start" }), del("s0002")]) {
      await expect(change(legacy, [op])).rejects.toMatchObject({ status: 409, extra: { code: "needs_rebuild", opIndex: null } });
      expect(complete(legacy)).toEqual(old);
    }
    // A verified keyed legacy canvas rev (before anchors were stored) may be moved.
    const { buildSite } = await import("@stash/maker/site");
    const keyed = newMake();
    const spec = onePage([{ key: "a", name: "Anchor pricing", html: "<p>Pricing</p>" }, { key: "b", name: "B", html: "<p>B</p>" }]);
    const outDir = makePath(keyed, "site/r1").abs;
    const rendered = await buildSite({ spec, outDir, mediaDir: mediaDir(keyed), resolveMedia: () => null, fonts: [], defaultFont: null, source: "canvas" });
    const version = { rev: 1, kind: "build", createdAt: "2026-12-09T00:00:00Z", note: "Legacy", pages: rendered.pages, bytes: rendered.bytes, fromRev: null, warnings: [], source: "canvas" };
    commitMakeVersion(store(), { makeId: keyed, expectRev: 0, kind: "build", json: () => version, patch: { spec } });
    writeFileSync(join(outDir, "provenance.json"), JSON.stringify({ spec, madeFrom: [], bindings: rendered.bindings }));
    const oldPage = page(keyed, 1);
    await change(keyed, [move("a", { at: "end" })]); expect(await part(keyed, 2, "a")).toBe(await part(keyed, 1, "a")); expect(page(keyed, 2)).toContain('id="anchor-pricing"');
    await clean(keyed);
    const norm = (s: string) => s.replace(/data-stash-id="[^"]+"/g, 'data-stash-id="normalized"');
    await buildSiteRev(sc, keyed, state(keyed).spec!, { expectRev: 2, deps: deps() });
    expect(norm(page(keyed, 3))).toBe(norm(page(keyed, 2))); expect(page(keyed, 3, "styles.css")).toBe(page(keyed, 2, "styles.css"));
    const restored = await restoreSiteRev(sc, keyed, { rev: 3, restoreRev: 1 }, deps()); expect(restored.version.rev).toBe(4); expect(page(keyed, 4)).toBe(oldPage);
  });

  it("2a-13: generated keys reserve deleted holders, repeated legacy keys, max-length name slugs", async () => {
    const name = "x".repeat(80), key = "x".repeat(36);
    const id = await built(onePage([{ key: "a", name: "A", html: "<p>A</p>" }, { key, name, html: "<p>Old</p>" }]));
    await change(id, [remove(key), { ...insert(), name } as Op, { ...insert(), name } as Op]);
    expect(state(id).spec!.pages[0]!.sections.map(s => s.key)).toEqual(["a", key + "-2", key + "-3"]); await clean(id);
    const dup = await built({ ...two, pages: [{ ...two.pages[0]!, sections: [...two.pages[0]!.sections, { key: "repeat", name: "Repeat", html: "<p>One</p>" }] }, { ...two.pages[1]!, sections: [...two.pages[1]!.sections, { key: "repeat", name: "Repeat", html: "<p>Two</p>" }] }] });
    await refuse(dup, [move("repeat", { at: "start" })], { status: 409, extra: { code: "duplicate_key", opIndex: 0 } });
    await refuse(dup, [insert("<p>Position</p>", { after: "repeat" })], { status: 409, extra: { code: "duplicate_key", opIndex: 0 } });
    await change(dup, [{ ...insert(), name: "Repeat" } as Op]); expect(state(dup).spec!.pages[0]!.sections.at(-1)!.key).toBe("repeat-2"); await clean(dup);
    await refuse(dup, [insert("<p>Wrong page</p>", { after: "team" })], { status: 400, extra: { code: "bad_page", opIndex: 0 } });
    const anchor = await built(onePage([{key:"a",name:"A",html:"<p>A</p>"},{key:"old",name:"Section",html:"<p>Old</p>"}]));
    await change(anchor,[remove("old"),insert(),{...insert(),name:"Anchor pricing"} as Op]);
    expect(await part(anchor,2,"section")).toContain('id="section-2"');
    expect(await part(anchor,2,"anchor-pricing")).toContain('id="section-anchor-pricing"');
    await clean(anchor);
  });

  const pricingInsert: Op = { op: "insert", page: "index", name: "Pricing", html: "<p>Inserted</p>", position: { at: "end" } };
  const pricingReplace: Op = { op: "section", key: "x", name: "Pricing", html: "<h2>Two</h2><p>roots</p>" };
  for (const [label, ops, expectedAnchors] of [
    ["P2 insert then replace", [pricingInsert, pricingReplace], ["pricing", "y", "pricing-2"]],
    ["mirror replace then insert", [pricingReplace, pricingInsert], ["pricing", "y", "pricing-2"]],
    ["two inserts plus replacement", [pricingInsert, pricingInsert, pricingReplace], ["pricing", "y", "pricing-2", "pricing-2-2"]],
  ] as const) {
    it(`2a-fix-B1: ${label} reserves the newly wrapped replacement anchor`, async () => {
      const id = await built(onePage([{ key: "x", name: "X", html: "<section><p>Single root</p></section>" }, { key: "y", name: "Y", html: "<p>Y</p>" }]));
      const result = await change(id, [...ops]);
      expect(result.version.rev).toBe(2);
      expect(state(id).versions.map(v => v.rev)).toEqual([2, 1]);
      const assertAnchors = async (rev: number, anchors?: readonly string[]) => {
        const stored = JSON.parse(page(id, rev, "provenance.json")).spec.pages[0].sections as { key: string; anchor: string }[];
        const ids = stored.map(s => s.anchor);
        expect(new Set(ids).size).toBe(ids.length);
        if (anchors) expect(ids).toEqual(anchors);
        for (const section of stored) {
          const html = await part(id, rev, section.key);
          const wrapper = html.slice(0, html.indexOf(">"));
          expect(wrapper.match(/(?:^|\s)id="([^"]+)"/)?.[1], section.key).toBe(section.anchor);
        }
        await clean(id, rev);
      };
      await assertAnchors(2, expectedAnchors);
      expect(await part(id, 2, "y")).toBe(await part(id, 1, "y"));
      expect((await change(id, [insert("<p>Follow-up</p>", { at: "start" })])).version.rev).toBe(3);
      await assertAnchors(3);
      expect((await change(id, [move("pricing", { at: "start" })])).version.rev).toBe(4);
      await assertAnchors(4);
    });
  }

  it("2a-fix-B1: final anchor divergence refuses the responsible insertion before any revision write", async () => {
    const { writeSiteChange } = await import("@stash/maker/site");
    const id = await built(onePage([{ key: "x", name: "X", html: "<section><p>Single root</p></section>" }, { key: "y", name: "Y", html: "<p>Y</p>" }]));
    const before = complete(id);
    const prov = JSON.parse(page(id, 1, "provenance.json"));
    const target = join(dir, id + "-anchor-invariant");
    // Force a late allocation defect through the existing internal resource callback, after preflight.
    // There is no production caller that can supply an anchor in the request.
    await expect(writeSiteChange({
      spec: prov.spec, bindings: prov.bindings, current: [{ path: "index", title: "Home", file: "index.html", html: page(id, 1) }],
      ops: [pricingReplace, pricingInsert], outDir: target, mediaDir: mediaDir(id), newMediaDir: join(target, ".media-new"),
      fonts: [], defaultFont: null, resolveMedia: () => null,
      prepareResources: async (candidate, bindings) => {
        candidate.pages[0]!.sections.find(s => s.key === "pricing")!.anchor = "pricing";
        return { bindings, fonts: [], resolveMedia: () => null };
      },
    })).rejects.toMatchObject({ code: "structure", opIndex: 1 });
    expect(existsSync(target)).toBe(false);
    expect(complete(id)).toEqual(before);
  });

  it("2a-fix-B1: a unique stored but divergent rendered anchor refuses without fencing legacy duplicates", async () => {
    const { writeSiteChange } = await import("@stash/maker/site");
    const id = await built(onePage([{ key: "a", name: "Same", html: "<p>First</p>" }, { key: "b", name: "Same", html: "<p>Second</p>" }]));
    const before = complete(id);
    const prov = JSON.parse(page(id, 1, "provenance.json"));
    expect(prov.spec.pages[0].sections.map((s: { anchor: string }) => s.anchor)).toEqual(["same", "same-2"]);
    // Simulate a verified pre-fix rev: its duplicate stored anchors reproduce the actual same and same-2 ids.
    prov.spec.pages[0].sections[1].anchor = "same";
    const input = {
      spec: prov.spec, bindings: prov.bindings, current: [{ path: "index", title: "Home", file: "index.html", html: page(id, 1) }],
      ops: [insert()], mediaDir: mediaDir(id), fonts: [], defaultFont: null, resolveMedia: () => null,
    };
    const good = await writeSiteChange({ ...input, outDir: join(dir, id + "-legacy-anchor-ok") });
    expect(good.unchanged).toBe(false);
    const target = join(dir, id + "-rendered-anchor-invariant");
    await expect(writeSiteChange({
      ...input, outDir: target, newMediaDir: join(target, ".media-new"),
      prepareResources: async (candidate, bindings) => {
        // No stored duplicate for this new anchor, but the renderer has already used it on the legacy second section.
        candidate.pages[0]!.sections[2]!.anchor = "same-2";
        return { bindings, fonts: [], resolveMedia: () => null };
      },
    })).rejects.toMatchObject({ code: "structure", opIndex: 0, message: expect.stringContaining("rendered section anchor") });
    expect(existsSync(target)).toBe(false);
    expect(complete(id)).toEqual(before);
  });

  it("2a-fix-N1: a bad old JSON row hides only itself; needed history remains unknown", async () => {
    const id = await built(two);
    await change(id, [insert()]);
    await clean(id);
    await change(id, [insert("<p>Second insert</p>")]);
    await clean(id);
    store().prepare("UPDATE make_versions SET json = ? WHERE workspace_id = :workspace AND make_id = ? AND rev = ?").run("not JSON", id, 2);
    const current = state(id);
    expect(current.rev).toBe(3);
    expect(current.versions.map(v => v.rev)).toEqual([3, 1]);
    expect(current.pages).toEqual(current.versions[0]!.pages);
    expect(editsSinceBuild(current)).toBeNull();
    await expect(buildSiteRev(sc, id, { ...two, title: "Different" }, { expectRev: 3, agent: true, deps: deps() }))
      .rejects.toMatchObject({ status: 409, extra: { code: "history_incomplete" } });
    expect(state(id).versions.map(v => v.rev)).toEqual([3, 1]);
  });

  it("2a-5: a granted mock placeholder still refuses before any resolver or encoder", async () => {
    const { FIXTURES } = await import("@stash/schema/fixtures");
    const id = await built(two);
    const item = { ...FIXTURES.image, id: "u_placeholder", provenance: { ...FIXTURES.image.provenance, generation: { jobId: "g_1", mode: "generate" as const, provider: "mock" as const, model: "m", prompt: "fixture", sourceItemIds: [] } } };
    store().putItem(item);
    const run = "r_" + "cb".repeat(16); live(run, [item.id]);
    try {
      const before = complete(id), old = reads(), encoded = encodes;
      const res = await route(id, { expectRev: 1, ops: [insert(`<img src="stash:${item.id}">`)] }, { "x-stash-agent-run": run });
      expect(res.status).toBe(403); expect((await body(res)).error).toContain("placeholder"); expect(reads()).toBe(old); expect(encodes).toBe(encoded); expect(complete(id)).toEqual(before);
    } finally { agentGlobals().runs.delete(run); }
  });


  it("2a-5/10: a scrub-generated 61st slot refuses after earlier fresh copies, removing only the stage", async () => {
    const imgs = Array.from({ length: 58 }, (_, i) => `<img src="stash:img_${i + 1}">`).join("");
    const id = await built(onePage([{ key: "a", name: "A", html: imgs }, { key: "b", name: "B", html: "<p>Keep</p>" }], { mode: "scroll" } as never));
    const html = '<img src="stash:img_59"><section data-sc-act="scrub"><video data-sc-scrub muted playsinline src="stash:vid_1" poster="stash:vid_1"></video></section>';
    let calls = 0;
    const resolveMedia = (ref: { itemId: string ;}, _find: unknown, _store: unknown, slot: string) => {
      calls++;
      if (ref.itemId === "vid_1" && slot === "image") return null; // only the actual encode makes the 61st slot available
      const file = lib.files[ref.itemId]; return file ? { file, bytes: readFileSync(file).length } : null;
    };
    const encoded = encodes;
    await refuse(id, [insert(html)], { status: 422 }, deps({ resolveMedia }));
    expect(calls).toBe(3);
    expect(encodes).toBe(encoded + 1);
  });


  it("2a-16: known combined bytes refuse before any new media resolver or scrub encoder", async () => {
    const { writeSiteChange } = await import("@stash/maker/site");
    const id = await built(onePage([{ key: "a", name: "A", html: '<img src="stash:img_1">' }], { mode: "scroll" } as never));
    const prov = JSON.parse(page(id, 1, "provenance.json"));
    const bound = Object.values(prov.bindings.media)[0] as string;
    writeFileSync(join(mediaDir(id), bound), Buffer.alloc(15000, 1));
    const before = complete(id);
    const resolveMedia = vi.fn(() => { throw Error("resolver must not be called"); });
    const encodeScrub = vi.fn(async () => { throw Error("encoder must not be called"); });
    const target = join(dir, id + "-oversize");
    await expect(writeSiteChange({
      spec: prov.spec, bindings: prov.bindings, current: [{ path: "index", title: "Home", file: "index.html", html: page(id, 1) }],
      ops: [insert('<section data-sc-act="scrub"><video data-sc-scrub src="stash:vid_1"></video></section>')],
      outDir: target, mediaDir: mediaDir(id), newMediaDir: join(target, ".media-new"),
      fonts: [], defaultFont: null, resolveMedia, encodeScrub, maxBytes: 10000,
    })).rejects.toThrow(/byte limit/);
    expect(resolveMedia).not.toHaveBeenCalled(); expect(encodeScrub).not.toHaveBeenCalled();
    expect(existsSync(target)).toBe(false); expect(complete(id)).toEqual(before);
  });

});

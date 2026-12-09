// @vitest-environment node
/**
 * S3b-1 done checks (brief docs/plans/2026-12-09-maker-canvas-s3b1-brief.md, "Done checks" 1 to 9) and the lead's
 * rulings 2, 4 and 5: the stored spec is the truth for every write. Each test is named for the rule it proves. Only
 * service functions and routes that also exist at the branch point are used, so the red run fails on behaviour.
 */
import { fixtureScope } from "../../fixture-store";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempStore } from "../../agent/server/helpers";

const dir = tempStore("site-s3b1");
mkdirSync(join(dir, "library"));
writeFileSync(join(dir, "library", "library.json"), JSON.stringify({ version: 1, generated: "2026-12-09", boards: [], items: [] }));
process.env.STASH_DATA_HOME = join(dir, "library");
const { commitMakeVersion, getStore, MakeStore, makePath } = await import("@stash/data");
const { buildSite, sectionRange } = await import("@stash/maker/site");
const { buildSiteRev, editSiteRev, rebuildSectionRev, restoreSiteRev, siteState } = await import("@/maker/site/service");
const { siteTailwindDir } = await import("@/maker/site/paths");
const { agentGlobals } = await import("@/agent-server/state");
const buildRoute = await import("@/app/api/makes/[makeId]/site/build/route");
const editRoute = await import("@/app/api/makes/[makeId]/site/edit/route");

const BASE = "http://127.0.0.1:5346";
const H = { host: "127.0.0.1:5346" };
const json = (b: unknown, extra: Record<string, string> = {}) => ({ method: "POST", headers: { ...H, "content-type": "application/json", ...extra }, body: JSON.stringify(b) });
const ctx = (makeId: string) => ({ params: Promise.resolve({ makeId }) });
const body = async (res: Response) => (await res.json()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const src = join(dir, "src");
mkdirSync(src, { recursive: true });
const files: Record<string, string> = { img_1: join(src, "img.jpg"), img_2: join(src, "img2.jpg"), vid_1: join(src, "vid.mp4") };
writeFileSync(files.img_1!, "fake-jpeg-bytes-v1");
writeFileSync(files.img_2!, "second-image-bytes");
writeFileSync(files.vid_1!, "fake-mp4-bytes-v1");
writeFileSync(join(src, "scrub.mp4"), "fake-scrub-video");
writeFileSync(join(src, "scrub-poster.jpg"), "fake-scrub-poster");
writeFileSync(join(src, "font.woff2"), "fake-font-bytes");
let resolved = 0;
let fontReads = 0;
const resolveMedia = (ref: { itemId: string }, _find: unknown, _store: unknown, slot?: string) => {
  resolved++;
  const f = files[ref.itemId];
  if (!f) return null;
  if (slot === "image" && f.endsWith(".mp4")) return { file: files.img_1!, bytes: 18 };
  return { file: f, bytes: readFileSync(f).length };
};
const deps = (extra: Record<string, unknown> = {}) =>
  ({
    resolveMedia,
    resolveFonts: (ids: readonly string[]) => {
      fontReads++;
      return { fonts: ids.map((itemId) => ({ itemId, family: "Testa", files: [{ file: join(src, "font.woff2"), format: "woff2", style: "normal", variable: true }] })), warnings: [] };
    },
    defaultFontFile: null,
    encodeScrub: async () => ({ video: join(src, "scrub.mp4"), poster: join(src, "scrub-poster.jpg") }),
    ...extra,
  }) as never;

const sc = fixtureScope("c_s3b1");
const store = () => getStore(sc);
let n = 0;
const newMake = () => new MakeStore(store()).ensure({ canvasId: "c_s3b1", frameId: `f_s3b1_${++n}`, makeType: "site", title: "Studio" }).id;
const page = (id: string, rev: number, file = "index.html") => readFileSync(join(makePath(id, `site/r${rev}`).abs, file), "utf8");
const css = (id: string, rev: number) => readFileSync(join(makePath(id, `site/r${rev}`).abs, "styles.css"), "utf8");
const mediaDir = (id: string) => makePath(id, "site/media").abs;
const state = (id: string) => siteState(id, store());

/** The data-stash-id of the first element with this tag and exact text on a page. */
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

/** Every rev the checks below wrote, for done check 3. */
const written: { id: string; rev: number }[] = [];
const keep = (id: string, rev: number) => (written.push({ id, rev }), rev);

async function built(spec: unknown = SPEC): Promise<string> {
  const id = newMake();
  await buildSiteRev(sc, id, spec as never, { expectRev: 0, deps: deps() });
  return id;
}

describe("S3b-1 done check 1: Build again of the stored spec keeps targeted edits (decision 1)", () => {
  it("a text, an href and an alt edit are all in the rev that Build again makes", async () => {
    const id = await built();
    keep(id, 1);
    const v1 = page(id, 1);
    await editSiteRev(sc, id, {
      rev: 1,
      edits: [
        { op: "text", page: "index", stashId: idOf(v1, "h1", "Hello there"), text: "Hello edited" },
        { op: "attr", page: "index", stashId: /<a data-stash-id="(s[0-9a-z]+)" href="https:\/\/example.com\/"/.exec(v1)![1]!, name: "href", value: "https://example.org/" },
        { op: "attr", page: "index", stashId: /<img data-stash-id="(s[0-9a-z]+)"/.exec(v1)![1]!, name: "alt", value: "A new alt" },
      ],
    }, deps());
    keep(id, 2);
    const again = await buildSiteRev(sc, id, state(id).spec!, { expectRev: 2, deps: deps() });
    expect(again.version).toMatchObject({ rev: 3, kind: "build" });
    keep(id, 3);
    const v3 = page(id, 3);
    expect(v3).toContain(">Hello edited</h1>");
    expect(v3).toContain(`href="https://example.org/"`);
    expect(v3).toContain(`alt="A new alt"`);
    expect(v3).not.toContain("Hello there");
  });
});

describe("S3b-1 done check 2: only touched fragments change; the shared header changes on every page (decisions 7, 10)", () => {
  it("a text edit, a section replace and a header edit leave every other byte of every page as it was", async () => {
    const id = await built();
    keep(id, 1);
    const r1 = { index: page(id, 1), about: page(id, 1, "about.html") };
    await editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(r1.index, "p", "Work text"), text: "New work" }] }, deps());
    keep(id, 2);
    const r2 = { index: page(id, 2), about: page(id, 2, "about.html") };
    expect(r2.index).toBe(r1.index.replace(">Work text<", ">New work<"));
    expect(r2.about).toBe(r1.about);
    expect(css(id, 2)).toBe(css(id, 1));

    await rebuildSectionRev(sc, id, { rev: 2, key: "hero", html: `<section class="py-24"><h1 class="text-7xl">New hero</h1></section>` }, deps());
    keep(id, 3);
    const r3 = { index: page(id, 3), about: page(id, 3, "about.html") };
    const outside = (html: string) => {
      const r = sectionRange(html, "hero")!;
      return html.slice(0, r.start) + html.slice(r.end);
    };
    expect(outside(r3.index)).toBe(outside(r2.index));
    expect(r3.index).toContain("New hero");
    expect(r3.about).toBe(r2.about);

    await editSiteRev(sc, id, { rev: 3, edits: [{ op: "text", page: "index", stashId: idOf(r3.index, "a", "About"), text: "About us" }] }, deps());
    keep(id, 4);
    const r4 = { index: page(id, 4), about: page(id, 4, "about.html") };
    expect(r4.index).toBe(r3.index.replace(">About</a>", ">About us</a>"));
    expect(r4.about).toBe(r3.about.replace(">About</a>", ">About us</a>"));
    expect(r4.index).toMatch(/<a [^>]*aria-current="page"[^>]*>Home<\/a>/);
    expect(r4.about).toMatch(/<a [^>]*aria-current="page"[^>]*>About us<\/a>/);
    expect(state(id).spec!.header!.html).toContain(">About us</a>");
  });
});

describe("S3b-1 ruling 2 / decision 14: warnings per fragment", () => {
  it("an untouched fragment keeps its warnings, a touched one's are replaced, and no edit writes an empty list", async () => {
    const spec = {
      ...SPEC,
      header: undefined,
      footer: undefined,
      pages: [
        {
          path: "index",
          title: "Home",
          sections: [
            { key: "hero", name: "Hero", html: `<section><h1>Hi</h1><blink>x</blink></section>` },
            { key: "work", name: "Work", html: `<p>Work</p><marquee>y</marquee>` },
          ],
        },
      ],
    };
    const id = await built(spec);
    const hero = "Hero: unwrapped <blink>";
    const work = "Work: unwrapped <marquee>";
    expect(state(id).versions.at(-1)!.warnings).toEqual(expect.arrayContaining([hero, work]));
    const edit = await editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(page(id, 1), "h1", "Hi"), text: "Hello" }] }, deps());
    expect(edit.version.warnings).toEqual(expect.arrayContaining([hero, work]));
    const replaced = await rebuildSectionRev(sc, id, { rev: 2, key: "hero", html: `<section><h1>Clean</h1></section>` }, deps());
    expect(replaced.version.warnings).toContain(work);
    expect(replaced.version.warnings).not.toContain(hero);
  });
});

/** A rev's pages with stash-id values numbered by first use, so a full build and a targeted write compare. */
const norm = (html: string) => {
  const seen = new Map<string, string>();
  return html.replace(/data-stash-id="([^"]+)"/g, (_m, v: string) => `data-stash-id="${seen.get(v) ?? (seen.set(v, `n${seen.size}`), `n${seen.size - 1}`)}"`);
};

describe("S3b-1 done check 3: every written rev equals a clean full render of its stored spec and bindings", () => {
  it("pages (stash ids normalised) and styles.css match for every rev of checks 1 and 2", async () => {
    expect(written.length).toBeGreaterThanOrEqual(7);
    for (const { id, rev } of written) {
      const dirRev = makePath(id, `site/r${rev}`).abs;
      const prov = JSON.parse(readFileSync(join(dirRev, "provenance.json"), "utf8")) as { spec: never; bindings?: never };
      const out = mkdtempSync(join(tmpdir(), "s3b1-render-"));
      try {
        // Never asks the library: every ref the rev uses is bound.
        const res = await buildSite({ spec: prov.spec, outDir: out, mediaDir: mediaDir(id), resolveMedia: () => null, fonts: [], defaultFont: null, tailwindDir: siteTailwindDir(), bindings: prov.bindings } as never);
        for (const p of res.pages) expect(norm(readFileSync(join(out, p.file), "utf8")), `r${rev} ${p.file}`).toBe(norm(page(id, rev, p.file)));
        expect(readFileSync(join(out, "styles.css"), "utf8"), `r${rev} styles.css`).toBe(css(id, rev));
      } finally {
        rmSync(out, { recursive: true, force: true });
      }
    }
  });
});

describe("S3b-1 done check 4: stale, refused and no-op writes leave nothing behind (decision 8)", () => {
  it("rev count, rev folders and the media folder are unchanged", async () => {
    const id = await built();
    const snap = () => ({ rev: state(id).rev, versions: state(id).versions.length, revs: readdirSync(makePath(id, "site").abs).sort(), media: readdirSync(mediaDir(id)).sort() });
    const before = snap();
    const v1 = page(id, 1);
    await expect(editSiteRev(sc, id, { rev: 0, edits: [{ op: "text", page: "index", stashId: idOf(v1, "h1", "Hello there"), text: "x" }] }, deps())).rejects.toMatchObject({ status: 409 });
    expect(snap()).toEqual(before);
    // A new author anchor that collides with one in another section is refused after its new image was copied.
    await expect(
      rebuildSectionRev(sc, id, { rev: 1, key: "hero", html: `<section><h2 id="anchor-work">Clash</h2><img src="stash:img_2" alt="two"></section>` }, deps()),
    ).rejects.toMatchObject({ status: 422 });
    expect(snap()).toEqual(before);
    const same = await editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(v1, "h1", "Hello there"), text: "Hello there" }] }, deps());
    expect(same.version.rev).toBe(1);
    expect(snap()).toEqual(before);
  });
});

describe("S3b-1 done check 5 and ruling 4: bound media is never asked from the library again", () => {
  const mediaOf = (html: string) => [...html.matchAll(/src="(media\/[^"]+)"/g)].map((m) => m[1]);

  it("after the library file changed, a text edit, Build again and a section replace that keeps the ref keep the old file", async () => {
    const id = await built();
    const old = mediaOf(page(id, 1));
    expect(old).toHaveLength(1);
    writeFileSync(files.img_1!, "fake-jpeg-bytes-v2, changed in the library");
    try {
      const v1 = page(id, 1);
      resolved = 0;
      await editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId: idOf(v1, "p", "Intro text"), text: "Intro edited" }] }, deps());
      expect(mediaOf(page(id, 2))).toEqual(old);
      await buildSiteRev(sc, id, state(id).spec!, { expectRev: 2, deps: deps() });
      expect(mediaOf(page(id, 3))).toEqual(old);
      await rebuildSectionRev(sc, id, { rev: 3, key: "hero", html: `<section class="p-4"><h1>Kept image</h1><img src="stash:img_1" alt="Hero image"></section>` }, deps());
      expect(mediaOf(page(id, 4))).toEqual(old);
      expect(resolved).toBe(0);
      expect(readdirSync(mediaDir(id))).toEqual([old[0]!.slice("media/".length)]);
    } finally {
      writeFileSync(files.img_1!, "fake-jpeg-bytes-v1");
    }
  });

  it("a bound file gone from media/ is refused unless the item is authorized again; an agent run without it gets 403", async () => {
    const id = await built();
    const name = mediaOf(page(id, 1))[0]!.slice("media/".length);
    rmSync(join(mediaDir(id), name));
    const v1 = page(id, 1);
    const edit = { rev: 1, edits: [{ op: "text" as const, page: "index", stashId: idOf(v1, "p", "Intro text"), text: "Intro edited" }] };
    resolved = 0;
    await expect(editSiteRev(sc, id, edit, deps())).rejects.toMatchObject({ status: 409, extra: { code: "media_missing" } });
    expect(resolved).toBe(0);
    expect(state(id).rev).toBe(1);

    const run = "r_" + "4".repeat(32);
    agentGlobals().runs.set(run, { runId: run, scope: "canvas:c_s3b1", agentName: "a", conversationId: "c", storeScope: fixtureScope(), allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(["other"]), push: () => undefined });
    try {
      const res = await editRoute.POST(new Request(`${BASE}/x`, json(edit, { "x-stash-agent-run": run })), ctx(id));
      expect(res.status).toBe(403);
      expect((await body(res)).error).toMatch(/img_1/);
    } finally {
      agentGlobals().runs.delete(run);
    }
    expect(state(id).rev).toBe(1);

    const ok = await editSiteRev(sc, id, edit, deps({ authorized: ["img_1"] }));
    expect(ok.version.rev).toBe(2);
    expect(existsSync(join(mediaDir(id), name))).toBe(true);
  });
});

describe("S3b-1 ruling 5: fonts the rev does not bind are read only once authorized", () => {
  const withFont = { ...SPEC, fontItemIds: ["font_1"] };

  it("an older rev (no bindings) and a rev whose font file is gone refuse the edit until the font is allowed", async () => {
    const id = await built(withFont);
    const prov = join(makePath(id, "site/r1").abs, "provenance.json");
    const raw = JSON.parse(readFileSync(prov, "utf8")) as Record<string, unknown>;
    delete raw.bindings;
    writeFileSync(prov, JSON.stringify(raw));
    const v1 = page(id, 1);
    const edit = { rev: 1, edits: [{ op: "text" as const, page: "index", stashId: idOf(v1, "p", "Intro text"), text: "Intro edited" }] };
    fontReads = 0;
    await expect(editSiteRev(sc, id, edit, deps())).rejects.toMatchObject({ status: 403, extra: { code: "needs_authorization" } });
    expect(fontReads).toBe(0);
    const ok = await editSiteRev(sc, id, edit, deps({ authorized: ["font_1"] }));
    expect(ok.version.rev).toBe(2);
    expect(fontReads).toBe(1);

    for (const f of readdirSync(mediaDir(id))) if (f.startsWith("f-")) rmSync(join(mediaDir(id), f));
    const v2 = page(id, 2);
    const next = { rev: 2, edits: [{ op: "text" as const, page: "index", stashId: idOf(v2, "p", "Intro edited"), text: "Intro again" }] };
    fontReads = 0;
    await expect(editSiteRev(sc, id, next, deps())).rejects.toMatchObject({ status: 403, extra: { code: "needs_authorization" } });
    expect(fontReads).toBe(0);
    expect((await editSiteRev(sc, id, next, deps({ authorized: ["font_1"] }))).version.rev).toBe(3);
  });
});

/** Load a fixture made by the branch-point code into a new make (versions, spec, rev files, media). */
function loadFixture(name: string): string {
  const root = join(import.meta.dirname, "fixtures", "s3b1-legacy", name);
  const make = JSON.parse(readFileSync(join(root, "make.json"), "utf8")) as { spec: never; madeFrom: never; specs: never[] };
  const versions = JSON.parse(readFileSync(join(root, "versions.json"), "utf8")) as { rev: number; kind: string; json: unknown }[];
  const id = newMake();
  versions.forEach((v, i) =>
    commitMakeVersion(store(), { makeId: id, expectRev: v.rev - 1, kind: v.kind, json: () => v.json, patch: { spec: i === versions.length - 1 ? make.spec : (make.specs[i] ?? make.spec), madeFrom: make.madeFrom } }),
  );
  cpSync(join(root, "site"), makePath(id, "site").abs, { recursive: true });
  return id;
}

describe("S3b-1 done check 6: revs written by the branch-point code (decision 11)", () => {
  it("an old build: a text edit lands in the spec and the rev is marked specSync", async () => {
    const id = loadFixture("old-build");
    const out = await editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "about", stashId: idOf(page(id, 1, "about.html"), "p", "We are a team."), text: "We grew." }] }, deps());
    expect(out.version).toMatchObject({ rev: 2, specSync: true });
    expect(page(id, 2, "about.html")).toBe(page(id, 1, "about.html").replace(">We are a team.<", ">We grew.<"));
    expect(out.state.spec!.pages[1]!.sections[0]!.html).toContain("<p>We grew.</p>");
  });

  it("an old edit rev: its hand edits are lifted into the spec together with the new edit", async () => {
    const id = loadFixture("old-edit");
    const v2 = page(id, 2);
    const out = await editSiteRev(sc, id, { rev: 2, edits: [{ op: "text", page: "index", stashId: idOf(v2, "p", "Work text"), text: "Work edited" }] }, deps());
    expect(out.version).toMatchObject({ rev: 3, specSync: true });
    expect(out.version.note).toContain("2 earlier hand edits kept");
    expect(page(id, 3)).toBe(v2.replace(">Work text<", ">Work edited<"));
    const all = JSON.stringify(out.state.spec);
    for (const t of ["Hello edited", "We are a small team.", "Work edited"]) expect(all).toContain(t);
  });

  for (const name of ["old-header-edit", "old-restore-no-spec"]) {
    it(`${name}: refused with the named state and its one action, no new rev`, async () => {
      const id = loadFixture(name);
      const rev = state(id).rev;
      const html = page(id, rev);
      const target = /<p data-stash-id="(s[0-9a-z]+)">([^<]+)<\/p>/.exec(html)!;
      await expect(editSiteRev(sc, id, { rev, edits: [{ op: "text", page: "index", stashId: target[1]!, text: "Changed" }] }, deps())).rejects.toMatchObject({
        status: 409,
        extra: { code: "needs_rebuild", state: "This version cannot be edited in place", action: "Rebuild from the stored description" },
      });
      expect(state(id).rev).toBe(rev);
    });
  }

  for (const name of ["old-header-edit", "old-restore-no-spec"]) {
    it(`${name}: the one action (Rebuild from the stored description, as the client posts it) makes a specSync rev that takes an edit`, async () => {
      const id = loadFixture(name);
      const before = state(id);
      expect(before.spec).not.toBeNull();
      const res = await buildRoute.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: before.spec, expectRev: before.rev })), ctx(id));
      expect(res.status).toBe(200);
      const out = await body(res);
      expect(out.version).toMatchObject({ rev: before.rev + 1, kind: "build", specSync: true });
      const html = page(id, before.rev + 1, "about.html");
      const edited = await editSiteRev(sc, id, { rev: before.rev + 1, edits: [{ op: "text", page: "about", stashId: idOf(html, "h2", "Team"), text: "Changed" }] }, deps());
      expect(edited.version).toMatchObject({ rev: before.rev + 2, specSync: true });
    });
  }

  it("an old edit rev: Build again of the stored spec does not hold its hand edits, so the person is still asked (UI keeps the count confirm for a rev without specSync)", async () => {
    const id = loadFixture("old-edit");
    const before = state(id);
    expect(before.versions.find((v) => v.rev === before.rev)?.specSync).not.toBe(true);
    const res = await buildRoute.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: before.spec, expectRev: before.rev })), ctx(id));
    expect(res.status).toBe(200);
    expect(page(id, before.rev)).toContain("Hello edited");
    expect(page(id, before.rev + 1)).not.toContain("Hello edited");
  });

  it("an unkeyed canvas-source site: a text edit changes only that text and keeps the canvas anchors", async () => {
    const id = loadFixture("old-canvas");
    const v1 = page(id, 1);
    const m = /<([a-z0-9]+) data-stash-id="(s[0-9a-z]+)"[^>]*>Big title<\/\1>/.exec(v1)!;
    const out = await editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "index", stashId: m[2]!, text: "Bigger title" }] }, deps());
    expect(out.version.rev).toBe(2);
    expect(page(id, 2)).toBe(v1.replace(">Big title<", ">Bigger title<"));
    expect(JSON.stringify(out.state.spec)).toContain("Bigger title");
  });

  it("a scroll site with a scrubbed video and an old edit: the edit lifts, the bound scrub files stay", async () => {
    const id = loadFixture("old-scroll");
    const v2 = page(id, 2);
    resolved = 0;
    const out = await editSiteRev(sc, id, { rev: 2, edits: [{ op: "text", page: "index", stashId: idOf(v2, "h2", "After the film"), text: "After it" }] }, deps());
    expect(out.version.rev).toBe(3);
    expect(page(id, 3)).toBe(v2.replace(">After the film<", ">After it<"));
    expect(resolved).toBe(0);
    expect(JSON.stringify(out.state.spec)).toContain("Plain text, edited");
  });
});

describe("S3b-1 done check 7: the element map addresses the right element or refuses (decision 2)", () => {
  it("past a dropped image and an unwrapped tag the right text changes; a repaired parse refuses", async () => {
    const spec = {
      ...SPEC,
      header: undefined,
      footer: undefined,
      pages: [
        {
          path: "index",
          title: "Home",
          sections: [
            { key: "a", name: "A", html: `<p>Lead</p><img src="stash:no_such_item" alt="gone"><blink><p>Inside</p></blink><p>Target</p>` },
            { key: "b", name: "B", html: `<p>One<div>Two</div></p>` },
          ],
        },
      ],
    };
    const id = await built(spec);
    const v1 = page(id, 1);
    expect(v1).not.toContain("<img");
    const out = await editSiteRev(sc, id, {
      rev: 1,
      edits: [
        { op: "text", page: "index", stashId: idOf(v1, "p", "Target"), text: "Target edited" },
        { op: "text", page: "index", stashId: idOf(v1, "p", "Inside"), text: "Inside edited" },
      ],
    }, deps());
    expect(out.state.spec!.pages[0]!.sections[0]!.html).toBe(`<p>Lead</p><img src="stash:no_such_item" alt="gone"><blink><p>Inside edited</p></blink><p>Target edited</p>`);
    expect(page(id, 2)).toBe(v1.replace(">Target<", ">Target edited<").replace(">Inside<", ">Inside edited<"));
    const repaired = /<p data-stash-id="(s[0-9a-z]+)">One<\/p>/.exec(page(id, 2))![1]!;
    await expect(editSiteRev(sc, id, { rev: 2, edits: [{ op: "text", page: "index", stashId: repaired, text: "Uno" }] }, deps())).rejects.toMatchObject({ status: 400, extra: { code: "ambiguous" } });
    expect(state(id).rev).toBe(2);
  });
});

describe("S3b-1 done check 8: agent build_site on a built site (decision 13)", () => {
  const run = "r_" + "8".repeat(32);
  const agent = { "x-stash-agent-run": run };
  const plain = { ...SPEC, header: undefined, footer: undefined, pages: [{ path: "index", title: "Home", sections: [{ key: "a", name: "A", html: "<p>One</p>" }] }] };
  const other = { ...plain, pages: [{ ...plain.pages[0]!, sections: [{ key: "a", name: "A", html: "<p>Another</p>" }] }] };
  const live = () => agentGlobals().runs.set(run, { runId: run, scope: "canvas:c_s3b1", agentName: "a", conversationId: "c", storeScope: fixtureScope(), allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set(), push: () => undefined });

  it("without expectRev refused; a different spec after an edit refused with the stated message; straight after a build allowed", async () => {
    live();
    try {
      const id = newMake();
      expect((await buildRoute.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: plain, expectRev: 0 })), ctx(id))).status).toBe(200);
      const noRev = await buildRoute.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: other }, agent)), ctx(id));
      expect(noRev.status).toBe(409);
      expect(await body(noRev)).toMatchObject({ code: "expect_rev", rev: 1 });
      expect(state(id).rev).toBe(1);

      const after = await buildRoute.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: other, expectRev: 1 }, agent)), ctx(id));
      expect(after.status).toBe(200);
      expect(state(id).rev).toBe(2);

      const p = idOf(page(id, 2), "p", "Another");
      expect((await editRoute.POST(new Request(`${BASE}/x`, json({ rev: 2, edits: [{ op: "text", page: "index", stashId: p, text: "Edited" }] })), ctx(id))).status).toBe(200);
      const refused = await buildRoute.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: plain, expectRev: 3 }, agent)), ctx(id));
      expect(refused.status).toBe(409);
      const b = await body(refused);
      expect(b.code).toBe("has_targeted_changes");
      expect(b.error).toContain("1 targeted change");
      expect(b.error).toContain("Use edit_site or rebuild_site_section");
      expect(b.error).toContain("the person can replace the whole site from the site's own actions");
      expect(state(id).rev).toBe(3);
      // The stored spec sent back unchanged is allowed: it holds the edit.
      const again = await buildRoute.POST(new Request(`${BASE}/x`, json({ source: "spec", spec: state(id).spec, expectRev: 3 }, agent)), ctx(id));
      expect(again.status).toBe(200);
      expect(page(id, 4)).toContain(">Edited</p>");
    } finally {
      agentGlobals().runs.delete(run);
    }
  });
});

describe("S3b-1 done check 9: restore carries specSync; a legacy rev is never marked (decision 12)", () => {
  it("restoring the branch-point rev is not specSync; restoring a verified rev is", async () => {
    const id = loadFixture("old-build");
    await editSiteRev(sc, id, { rev: 1, edits: [{ op: "text", page: "about", stashId: idOf(page(id, 1, "about.html"), "p", "We are a team."), text: "We grew." }] }, deps());
    const legacy = await restoreSiteRev(sc, id, { rev: 2, restoreRev: 1 }, deps());
    expect(legacy.version).toMatchObject({ rev: 3, kind: "restore", fromRev: 1 });
    expect(legacy.version.specSync).toBeUndefined();
    const verified = await restoreSiteRev(sc, id, { rev: 3, restoreRev: 2 }, deps());
    expect(verified.version).toMatchObject({ rev: 4, kind: "restore", fromRev: 2, specSync: true });
  });
});

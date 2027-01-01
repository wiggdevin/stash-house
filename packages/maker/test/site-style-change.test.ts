import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SiteSpecSchema, type SiteSpec, type SiteWriteOp } from "@stash/schema";
import { testChromium } from "./render-tools";
import { buildSite, writeSiteChange, type SiteFontSource, type SiteWriteInput } from "../src/site";
import { SCENE_START_CSS, SCROLL_FONT_CSS } from "../src/site/scroll";
import { elementRecords } from "../src/site/write";
import { buildRev, launchSiteBrowser, tmpDir } from "./site-browser";

async function withFixture<T>(
  html: string,
  fn: (f: {
    root: string; input: SiteWriteInput; id: (tag: string, nth?: number, page?: number) => string;
    change: (ops: SiteWriteOp[]) => Promise<{ result: Extract<Awaited<ReturnType<typeof writeSiteChange>>, { unchanged: false }>; html: string; css: string }>;
    refuse: (ops: SiteWriteOp[], code: string, opIndex?: number | null) => Promise<void>;
    font: (id: string) => SiteFontSource;
  }) => Promise<T>,
  palette = ["#111111", "#222222"], images: string[] = [], initialFonts: string[] = [], extra: Partial<SiteSpec> = {},
): Promise<T> {
  const root = tmpDir("stash-style-");
  const spec = SiteSpecSchema.parse({ title: "Test", palette, fontItemIds: initialFonts, pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html }] }], ...extra });
  const media = (id: string) => join(root, id + (id === "film" ? ".mp4" : ".png"));
  for (const id of images) writeFileSync(media(id), id);
  const font = (id: string): SiteFontSource => ({ itemId: id, family: id, files: [{ file: join(root, id + ".woff2"), format: "woff2", style: "normal", variable: true }] });
  for (const id of initialFonts) writeFileSync(join(root, id + ".woff2"), id);
  const common = { mediaDir: join(root, "media"), resolveMedia: (ref: { itemId: string }) => (images.includes(ref.itemId) ? { file: media(ref.itemId), bytes: ref.itemId.length } : null), fonts: initialFonts.map(font), defaultFont: null };
  try {
    const b = await buildRev(spec, { ...common, root });
    const id = (tag: string, nth = 0, page = 0) => [...elementRecords(b.current[page]!.html)].filter(([, r]) => r.el.tagName === tag)[nth]![0];
    const input: SiteWriteInput = { ...common, spec, bindings: b.out.bindings, current: b.current, outDir: join(root, "r2"), ops: [] };
    const change = async (ops: SiteWriteOp[]) => {
      const result = await writeSiteChange({ ...input, ops });
      if (result.unchanged) throw new Error("expected a rev");
      const outDir = join(root, "replay");
      await buildSite({ ...common, spec: result.spec, bindings: result.bindings, outDir });
      const norm = (h: string) => { const ids = new Map<string, string>(); return h.replace(/data-stash-id="([^"]+)"/g, (_m, v: string) => `data-stash-id="${ids.get(v) ?? (ids.set(v, `n${ids.size}`), ids.get(v))}"`); };
      for (const p of result.pages) expect(norm(readFileSync(join(outDir, p.file), "utf8"))).toBe(norm(readFileSync(join(input.outDir, p.file), "utf8")));
      expect(readFileSync(join(outDir, "styles.css"), "utf8")).toBe(readFileSync(join(input.outDir, "styles.css"), "utf8"));
      return { result, html: readFileSync(join(input.outDir, "index.html"), "utf8"), css: readFileSync(join(input.outDir, "styles.css"), "utf8") };
    };
    const refuse = async (ops: SiteWriteOp[], code: string, opIndex: number | null = 0) => {
      await expect(writeSiteChange({ ...input, ops })).rejects.toMatchObject({ code, opIndex });
      expect(existsSync(input.outDir)).toBe(false);
    };
    return await fn({ root, input, id, change, refuse, font });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

describe("targeted style writes", () => {
  it("edits a scroll site built before its text took the site's own fonts, and gives it them", async () => {
    await withFixture(`<section><h2 class="text-p1">First</h2></section>`, async (f) => {
      const now = readFileSync(join(f.root, "r1", "styles.css"), "utf8");
      expect(now.split(SCROLL_FONT_CSS).length).toBe(2);
      f.input.currentCss = now.replace(SCROLL_FONT_CSS, "");
      expect((await f.change([{ op: "class", page: "index", stashId: f.id("h2"), add: ["text-p2"], remove: ["text-p1"] }])).css).toContain(SCROLL_FONT_CSS);
    }, undefined, [], [], { mode: "scroll" });
  });

  it("edits a scroll site built before scenes had a starting value, and gives it one; any other difference still asks for a rebuild", async () => {
    await withFixture(`<section data-sc-act="pin" data-sc-span="2"><div data-sc-stage class="sc-stage"><h2 class="text-p1 opacity-[calc(1_-_var(--sc-p))]">First</h2></div></section>`, async (f) => {
      const now = readFileSync(join(f.root, "r1", "styles.css"), "utf8"), before = now.replace(SCROLL_FONT_CSS, "").replace(SCENE_START_CSS, "");
      expect([now.split(SCENE_START_CSS).length, before.includes("--sc-p: 0")]).toEqual([2, false]);
      const ops: SiteWriteOp[] = [{ op: "class", page: "index", stashId: f.id("h2"), add: ["text-p2"], remove: ["text-p1"] }];
      f.input.currentCss = before + "/* by hand */";
      await f.refuse(ops, "needs_rebuild", null);
      f.input.currentCss = before;
      expect((await f.change(ops)).css).toContain(SCENE_START_CSS);
    }, undefined, [], [], { mode: "scroll" });
  });

  it("turns scroll scrubbing on and off on a film, with the player attributes that follow it", async () => {
    const film = (attrs: string) => `<section data-sc-act="scrub" data-sc-span="3"><div data-sc-stage class="sc-stage"><video ${attrs} playsinline src="stash:film"></video></div></section>`;
    const scrub = async (attrs: string, value: string | null) => withFixture(film(attrs), async (f) => {
      const { html } = await f.change([{ op: "scroll", page: "index", stashId: f.id("video"), name: "data-sc-scrub", value }]);
      const { attrs: got } = [...elementRecords(html).values()].find((r) => r.el.tagName === "video")!.el;
      return got.map((a) => a.name).filter((n) => ["data-sc-scrub", "controls", "muted", "autoplay", "loop"].includes(n)).sort();
    }, undefined, ["film"], [], { mode: "scroll" });
    expect(await scrub("", "")).toEqual(["data-sc-scrub", "muted"]);
    expect(await scrub("autoplay loop muted", "")).toEqual(["data-sc-scrub", "muted"]);
    expect(await scrub("data-sc-scrub", null)).toEqual(["controls"]);
  });
  it("never passes a film that follows the scroll through a second time", async () => {
    await withFixture(`<section><h1>Hi</h1><p>x</p></section>`, async (f) => {
      const enc = join(f.root, "enc.mp4"), poster = join(f.root, "enc.jpg"), again: string[] = [];
      writeFileSync(enc, "scrub-video"); writeFileSync(poster, Buffer.from([0xff, 0xd8, 0xff, 0xd9])); writeFileSync(join(f.root, "film.mp4"), "raw");
      const ops: SiteWriteOp[] = [{ op: "section", key: "hero", html: `<section data-sc-act="scrub" data-sc-span="3"><div data-sc-stage class="sc-stage"><h1>Hi</h1><video data-sc-scrub playsinline src="stash:film"></video></div></section>` }];
      expect(await writeSiteChange({ ...f.input, ops, encodeScrub: async () => ({ video: enc, poster }), encodePlay: async (x) => { again.push(x); return null; } })).toMatchObject({ unchanged: false });
      const asked: unknown[] = [];
      await writeSiteChange({ ...f.input, ops, outDir: join(f.root, "failed"), mediaDir: join(f.root, "failed-media"), encodeScrub: async () => null, encodePlay: async (_, o) => { asked.push(o?.lighten); return null; } });
      expect(asked).toEqual([false]);
      expect([again, readdirSync(f.input.mediaDir).filter((n) => n.endsWith(".mp4")).map((n) => readFileSync(join(f.input.mediaDir, n), "utf8"))]).toEqual([[], ["scrub-video"]]);
    }, undefined, ["film"], [], { mode: "scroll" });
  });
  it("counts a film's size after it is made playable", async () => {
    await withFixture(`<section><h1>Hi</h1><p>x</p></section>`, async (f) => {
      const play = join(f.root, "play.mp4"); writeFileSync(play, "small"); writeFileSync(join(f.root, "film.mp4"), "x".repeat(400_000));
      const ops: SiteWriteOp[] = [{ op: "section", key: "hero", html: `<section><h1>Hi</h1><video controls src="stash:film"></video></section>` }];
      const at = { ...f.input, ops, maxBytes: 300_000 };
      await expect(writeSiteChange({ ...at, encodePlay: async () => null })).rejects.toThrow(/byte limit/);
      expect(await writeSiteChange({ ...at, encodePlay: async () => play })).toMatchObject({ unchanged: false });
    }, undefined, ["film"], [], { mode: "scroll" });
  });
  it("swaps one list of classes for another that shares some, and counts a repeated name once", async () => {
    await withFixture('<section><h1 class="absolute left-0 p-4">Hello</h1></section>', async (f) => {
      const r = await f.change([{ op: "class", page: "index", stashId: f.id("h1"), add: ["left-0", "p-6", "p-6"], remove: ["left-0", "p-4", "p-4"] }]);
      expect(r.html).toContain('class="absolute left-0 p-6">Hello');
      expect([r.css.includes(".left-0"), r.css.includes(".p-6"), r.css.includes(".p-4")]).toEqual([true, true, false]);
    });
  });
  it("replaces decoded classes, refuses ineffective/conflicting/bad/no-op/cap/duplicate ops, allows distinct variants", async () => {
    await withFixture('<section><h1 class="text-5xl &#108;eading-[1.05] url(bad)">Hello</h1><p class="text-5xl">Other</p></section>', async (f) => {
      const r = await f.change([{ op: "class", page: "index", stashId: f.id("h1"), add: ["text-6xl"], remove: ["text-5xl"] }]);
      expect([r.html.includes('class="leading-[1.05] text-6xl">Hello'), r.html.includes('class="text-5xl">Other'), r.css.includes(".text-6xl"), r.css.includes(".text-5xl")]).toEqual([true, true, true, true]);
    });
    await withFixture('<section><h1 class="text-5xl md:text-7xl leading-[1.05]">Hello</h1></section>', async (f) => {
      const op = (add: string[], remove?: string[]): SiteWriteOp => ({ op: "class", page: "index", stashId: f.id("h1"), add, remove });
      for (const [add, code] of [[["text-bogus"], "no_effect"], [["bg-p9"], "no_effect"], [["text-6xl"], "class_conflict"], [["text-[5rem]"], "class_conflict"], [["p-4", "p-6!"], "class_conflict"]] as const) await f.refuse([op([...add])], code);
      const r = await f.change([op(["text-6xl", "md:text-8xl", "text-[#F5EDE3]", "ring-2", "shadow-lg", "p-4", "px-6", "before:text-lg", "before:text-white", "group", "peer/name"], ["text-5xl", "md:text-7xl"])]);
      expect([r.html.includes("leading-[1.05] text-6xl md:text-8xl"), r.css.includes("var(--text-8xl)")]).toEqual([true, true]);
    });
    await withFixture('<section><h1 class="text-5xl sc-stage text-bogus">Hello</h1><p>Other</p></section>', async (f) => {
      const op = (add: string[] = [], remove: string[] = []): SiteWriteOp => ({ op: "class", page: "index", stashId: f.id("h1"), add, remove });
      for (const [add, remove] of [[["text-5xl"], []], [[], ["text-6xl"]], [[], ["text-bogus"]]]) await f.refuse([op(add, remove)], "no_effect");
      for (const t of ["url(bad)", 'bad"', "bad//x", "bad\\x", "x".repeat(161), "sc-new"]) await f.refuse([op([t])], "bad_value");
      for (const ops of [[op([], ["sc-stage"])], [op(["sc-stage"], ["sc-stage"])]]) await f.refuse(ops, "bad_value");
      await f.refuse([op(["text-5xl"], ["text-5xl"])], "no_effect");
      await f.refuse([op(["p-4"], ["p-4"])], "no_effect");
      await expect(f.change([op(["x".repeat(161)])])).rejects.toThrow(/161 characters, over the limit of 160/);
      await f.refuse([op(["p-4"]), op(["p-6"])], "collision", 1);
      expect((await f.change([{ op: "class", page: "index", stashId: f.id("p"), add: ["group", "group/name", "peer/name"] }])).html).toContain('class="group group/name peer/name"');
    });
    await withFixture('<section><h1 class="' + Array.from({ length: 120 }, (_, i) => `w-[${i}px]`).join(" ") + '">Hello</h1></section>', (f) => f.refuse([{ op: "class", page: "index", stashId: f.id("h1"), add: ["group"] }], "bad_value"));
    await withFixture("<section>" + Array.from({ length: 3 }, (_, p) => '<p class="' + Array.from({ length: 90 }, (_, i) => `w-[${p * 90 + i}px]`).join(" ") + '">Hello</p>').join("") + "</section>", (f) => f.refuse(Array.from({ length: 3 }, (_, i) => ({ op: "class", page: "index", stashId: f.id("p", i), add: ["text-white"] })), "bad_value", 2));
    await withFixture('<section><h1 class="text-5xl" class="text-9xl">Heading</h1></section>', (f) => f.refuse([{ op: "class", page: "index", stashId: f.id("h1"), add: ["p-4"] }], "ambiguous"));
    await withFixture('<section><h1>Heading</h1><p>' + "é".repeat(6000) + "</p></section>", async (f) => {
      f.input.maxBytes = 10000;
      await expect(writeSiteChange({ ...f.input, ops: [{ op: "class", page: "index", stashId: f.id("h1"), add: ["p-4"] }] })).rejects.toThrow(/byte limit/);
      expect(existsSync(f.input.outDir)).toBe(false);
    });
    await withFixture('<section><h1 class="text-5xl">Heading</h1></section>', async (f) => {
      const c: SiteWriteOp = { op: "class", page: "index", stashId: f.id("h1"), add: ["p-4"] };
      await f.refuse([c, { op: "section", key: "hero", html: "<section>Replacement</section>" }, c], "not_found", 2);
    });
    for (const replacement of ['class="p-8"', 'class="p-4" title="unrequested"']) {
      await withFixture("<section><h1>Heading</h1></section>", async (f) => {
        f.input.prepareResources = async (spec, bindings) => { spec.pages[0]!.sections[0]!.html = spec.pages[0]!.sections[0]!.html.replace('class="p-4"', replacement); return { bindings, fonts: [], resolveMedia: f.input.resolveMedia }; };
        await f.refuse([{ op: "class", page: "index", stashId: f.id("h1"), add: ["p-4"] }], "structure", null);
      });
    }
    await withFixture('<section><a title=hi/>Top</a><h2 title=hi/>Heading</h2><img src="stash:img_a"/></section>', async (f) => {
      const r = await f.change([{ op: "attr", page: "index", stashId: f.id("a"), name: "href", value: "#top" }, { op: "class", page: "index", stashId: f.id("h2"), add: ["p-4"] }, { op: "class", page: "index", stashId: f.id("img"), add: ["w-full"] }]);
      expect([r.html.includes('title="hi/" href="#top">Top</a>'), r.html.includes('title="hi/" class="p-4">Heading</h2>')]).toEqual([true, true]);
      const src = r.result.spec.pages[0]!.sections[0]!.html;
      expect([src.includes('<a title=hi/ href="#top">'), src.includes('<img src="stash:img_a" class="w-full"/>')]).toEqual([true, true]);
    }, undefined, ["img_a"]);
  }, 30_000);

  it("palette & recolor: palette-only CSS, slot order/shrink, simultaneous recolor, shared aliases, shadows/V2 guards, collapse fix", async () => {
    await withFixture('<section><h1 class="bg-p1">Hello</h1></section>', async (f) => {
      await f.refuse([{ op: "palette", colors: ["#111111", "#222222"] }], "no_effect");
      const r = await f.change([{ op: "palette", colors: ["#ABCDEF"] }]);
      expect([r.html, r.css.includes("--color-p1: #ABCDEF")]).toEqual([f.input.current[0]!.html, true]);
    });
    await withFixture('<section><h1 class="text-[#111111]">Hello</h1></section>', (f) => f.refuse([{ op: "class", page: "index", stashId: f.id("h1"), add: ["p-4"] }, { op: "palette", colors: ["#ABCDEF"] }], "no_effect", 1));
    await withFixture('<section><h1 class="bg-white bg-p2">Heading</h1></section>', (f) => f.refuse([{ op: "palette", colors: ["#123456", "#ABCDEF"] }], "class_conflict"), ["#123456"]);
    for (const rev of [false, true]) {
      await withFixture("<section><h1>Hello</h1></section>", (f) => { const ops: SiteWriteOp[] = [{ op: "class", page: "index", stashId: f.id("h1"), add: ["bg-p2"] }, { op: "palette", colors: ["#123456", "#ABCDEF"] }]; return f.change(rev ? ops.reverse() : ops); }, ["#123456"]);
    }
    await withFixture('<section><h1 class="bg-p2">Hello</h1></section>', async (f) => {
      await f.refuse([{ op: "palette", colors: ["#123456"] }], "no_effect");
      const r = await f.change([{ op: "palette", colors: ["#123456"] }, { op: "class", page: "index", stashId: f.id("h1"), remove: ["bg-p2"] }]);
      expect([r.html.includes("bg-p2"), r.css.includes(".bg-p2")]).toEqual([false, false]);
    });
    await withFixture(`<section class="bg-[#1C1410]"><h1 class="text-[#F5EDE3]/70 hover:bg-[#C2562B]">Hello</h1><p class="bg-[radial-gradient(circle,#c2562b55,transparent)] before:content-['#C2562B'] [&>#C2562B]:text-lg group/#C2562B">#C2562B</p><a href="#C2562B" class="text-[#abcd] bg-[#fff]">link</a></section>`, async (f) => {
      const r = await f.change([{ op: "text", page: "index", stashId: f.id("h1"), text: "Longer heading" }, { op: "class", page: "index", stashId: f.id("h1"), add: ["p-4"] }, { op: "palette", recolor: [{ from: "#1C1410", to: "#1B3331" }, { from: "#F5EDE3", to: "#F2E8CF" }, { from: "#C2562B", to: "#FF6F59" }, { from: "#AABBCC", to: "#112233" }, { from: "#FFFFFF", to: "#EEEEEE" }] }]);
      for (const s of ["bg-[#1B3331]", "text-[#F2E8CF]/70 hover:bg-[#FF6F59] p-4", "radial-gradient(circle,#FF6F5955,transparent)", "before:content-['#C2562B']", "group/#C2562B", 'href="#C2562B"', "text-[#112233dd] bg-[#EEEEEE]", ">#C2562B</p>"]) expect(r.html).toContain(s);
    });
    await withFixture(`<section><h1 class="text-[#123456]">A</h1><p class="text-[#ABCDEF]">B</p><div class="text-[#111111] text-[#222222]">C</div><span class="text-[color:color-mix(in_srgb,#345678,white)]">D</span><div class="before:content-['#876543'] [&>#998877]:text-lg group/#998877"></div><svg><text class="text-[#AAABBB]">X</text></svg></section>`, async (f) => {
      const rec = (from: string, to: string): SiteWriteOp => ({ op: "palette", recolor: [{ from, to }] });
      for (const from of ["#876543", "#998877", "#AAABBB", "#999999"]) await f.refuse([rec(from, "#000000")], "no_effect");
      await f.refuse([rec("#345678", "#000000")], "bad_value");
      await f.refuse([rec("#111111", "#222222")], "class_conflict");
      await f.refuse([rec("#123456", "#123456")], "no_effect");
      await f.refuse([{ op: "palette", recolor: [{ from: "#abcdef", to: "#000000" }, { from: "#ABCDEF", to: "#111111" }] }], "bad_value");
      const r = await f.change([{ op: "palette", recolor: [{ from: "#123456", to: "#ABCDEF" }, { from: "#ABCDEF", to: "#123456" }] }]);
      expect([r.html.includes('class="text-[#ABCDEF]">A'), r.html.includes('class="text-[#123456]">B')]).toEqual([true, true]);
    });
    await withFixture("", async (f) => {
      await f.refuse([{ op: "class", page: "index", stashId: f.id("nav"), add: ["p-4"] }, { op: "class", page: "about", stashId: f.id("nav", 0, 1), add: ["p-6"] }], "collision", 1);
      const r = await f.change([
        { op: "class", page: "about", stashId: f.id("nav", 0, 1), add: ["p-4"] }, { op: "text", page: "index", stashId: f.id("h1"), text: "A new longer heading" },
        { op: "remove_element", page: "index", stashId: f.id("p") }, { op: "attr", page: "index", stashId: f.id("a", 1), name: "href", value: "#changed" },
        { op: "section", key: "other", html: '<section class="bg-[#123456]">Replacement</section>' }, { op: "insert", page: "index", position: { at: "end" }, html: '<section class="text-[#123456]">Insert</section>' },
        { op: "move", key: "other", position: { at: "start" } }, { op: "palette", recolor: [{ from: "#123456", to: "#ABCDEF" }] },
      ]);
      const about = readFileSync(join(f.input.outDir, "about.html"), "utf8");
      expect([r.html.includes("#123456"), r.html.includes(">Remove<"), r.html.includes('href="#changed"'), r.html.includes(">A new longer heading<"), r.html.includes('class="bg-[#ABCDEF] p-4"'), about.includes('class="bg-[#ABCDEF] p-4"'), about.includes('class="text-[#ABCDEF]">Footer')]).toEqual([false, false, true, true, true, true, true]);
    }, undefined, [], [], {
      header: { html: '<nav class="bg-[#123456]"><a href="index">Home</a></nav>' }, footer: { html: '<footer class="text-[#123456]">Footer</footer>' },
      pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: '<section><h1 class="text-[#123456]">Hello</h1><p class="bg-[#123456]">Remove</p><a class="hover:text-[#123456]" href="#home">Link</a></section>' }, { key: "other", name: "Other", html: "<section>Old</section>" }] }, { path: "about", title: "About", sections: [{ key: "about", name: "About", html: "<section>About</section>" }] }],
    });
    await withFixture('<section><p class="bg-[#123456]">Unclosed<p>Second</p></section>', async (f) => {
      const pal: SiteWriteOp = { op: "palette", recolor: [{ from: "#123456", to: "#ABCDEF" }] };
      await f.refuse([pal], "ambiguous");
      expect((await f.change([{ op: "section", key: "hero", html: '<section><p class="bg-[#123456]">Closed</p><p>Second</p></section>' }, pal])).html).toContain('class="bg-[#ABCDEF]">Closed');
    });
    await withFixture('<section><h1 class="text-[#123456]">Heading</h1></section>', (f) => f.refuse([{ op: "class", page: "index", stashId: f.id("h1"), remove: ["text-[#123456]"], add: ["text-[#ABCDEF]"] }, { op: "palette", recolor: [{ from: "#ABCDEF", to: "#123456" }] }], "no_effect", 0));
    await withFixture('<section><h1 class="[color:#ABCDEF]">Heading</h1><p class="bg-[linear-gradient(#123456,var(--token_#999999))]">Gradient</p><div class="[color:color-mix(in_srgb,#654321,white)]">Mixed</div></section>', async (f) => {
      await f.refuse([{ op: "palette", recolor: [{ from: "#999999", to: "#000000" }] }], "bad_value");
      await f.refuse([{ op: "palette", recolor: [{ from: "#654321", to: "#000000" }] }], "bad_value");
      const r = await f.change([{ op: "palette", recolor: [{ from: "#ABCDEF", to: "#AABBCC" }, { from: "#123456", to: "#334455" }] }]);
      expect([r.html.includes("[color:#AABBCC]"), r.html.includes("linear-gradient(#334455,var(--token_#999999))")]).toEqual([true, true]);
    });
    await withFixture('<section><p class="bg-[#ABCDEF] shadow-[0_8px_30px_#ABCDEF]">Hi</p></section>', (f) => f.refuse([{ op: "text", page: "index", stashId: f.id("p"), text: "Hey" }, { op: "palette", recolor: [{ from: "#ABCDEF", to: "#112233" }] }], "bad_value", 1));
    await withFixture('<section><p class="shadow-[0_8px_30px_#ABCDEF]">Hi</p></section>', (f) => f.refuse([{ op: "palette", recolor: [{ from: "#ABCDEF", to: "#112233" }] }], "bad_value"));
    await withFixture('<section><h1 class="text-[#123456] bg-[#ABCDEF]">A</h1><p class="bg-[linear-gradient(#AABBCC,color-mix(in_srgb,#DDEEFF,white))]">B</p></section>', async (f) => {
      const r = await f.change([{ op: "palette", recolor: [{ from: "#123456", to: "#ABCDEF" }, { from: "#ABCDEF", to: "#123456" }, { from: "#AABBCC", to: "#100000" }] }]);
      expect([r.html.includes('class="text-[#ABCDEF] bg-[#123456]">A'), r.html.includes("linear-gradient(#100000,color-mix(in_srgb,#DDEEFF,white))")]).toEqual([true, true]);
    });
    await withFixture('<section><h1 class="text-5xl md:text-7xl text-[#ABCDEF] bg-p1">Hello</h1></section>', async (f) => {
      await f.refuse([{ op: "palette", colors: ["#111111"] }], "no_effect");
      const r = await f.change([{ op: "class", page: "index", stashId: f.id("h1"), add: ["max-sm:text-4xl"] }, { op: "palette", colors: ["#111111"], recolor: [{ from: "#ABCDEF", to: "#112233" }] }]);
      expect(r.html).toContain('class="text-5xl md:text-7xl text-[#112233] bg-p1 max-sm:text-4xl"');
    }, ["#111111"]);
    await withFixture('<section><div class="text-[#111111] text-[#222222]">C</div></section>', async (f) => {
      await f.refuse([{ op: "palette", recolor: [{ from: "#111111", to: "#222222" }] }], "class_conflict");
      expect((await f.change([{ op: "class", page: "index", stashId: f.id("div"), remove: ["text-[#222222]"] }, { op: "palette", recolor: [{ from: "#111111", to: "#222222" }] }])).html).toContain('class="text-[#222222]">C');
    });
  });

  it("media swaps & fonts: validates refs, skips discarded media, rebinds only new fonts, enforces 12-face cap and slot rules", async () => {
    await withFixture('<section><img src="stash:img_a"><p>Other</p></section>', async (f) => {
      const media = (src: string, stashId = f.id("img")): SiteWriteOp => ({ op: "media", page: "index", stashId, src });
      const resolver = vi.fn(f.input.resolveMedia); f.input.resolveMedia = resolver;
      for (const bad of ["https://example.com/a.png", "data:image/png;base64,AA==", "javascript:alert(1)", "/etc/passwd", "../x.png", "//example.com/image.png"]) await f.refuse([media(bad)], "bad_value");
      expect(resolver).not.toHaveBeenCalled();
      await f.refuse([media("stash:img_a")], "no_effect");
      await f.refuse([media("stash:missing")], "bad_value");
      await f.refuse([media("stash:img_b", f.id("p"))], "bad_value");
      const r = await f.change([media("stash:img_b"), { op: "class", page: "index", stashId: f.id("img"), add: ["w-full"] }, { op: "attr", page: "index", stashId: f.id("img"), name: "alt", value: "New alt" }]);
      const bound = r.result.bindings.media["img_b#@image"]!;
      expect([r.result.bindings.media["img_a#@image"], r.html.includes(`src="media/${bound}"`), r.html.includes('class="w-full"'), r.html.includes('alt="New alt"'), readFileSync(join(f.input.mediaDir, bound), "utf8")]).toEqual([undefined, true, true, true, "img_b"]);
    }, undefined, ["img_a", "img_b"]);
    await withFixture('<section><h1>Heading</h1><img src="stash:img_a"></section>', async (f) => {
      f.input.resolveMedia = () => { throw new Error("discarded ref must never resolve"); };
      const img = f.id("img"), r = await f.change([{ op: "media", page: "index", stashId: img, src: "stash:missing" }, { op: "remove_element", page: "index", stashId: img }]);
      expect([r.html.includes("<img"), r.result.bindings.media]).toEqual([false, {}]);
    }, undefined, ["img_a"]);
    await withFixture('<section><h1 class="font-display">Hello</h1><p class="font-sans">Body</p></section>', async (f) => {
      await f.refuse([{ op: "fonts", itemIds: ["font_a", "font_b"] }], "no_effect");
      await f.refuse([{ op: "fonts", itemIds: ["font_a", "font_a"] }], "bad_value");
      await f.refuse([{ op: "fonts", itemIds: ["font_missing"] }], "bad_value");
      const kept = f.input.bindings!.fonts!.faces.find((x) => x.family === "font_b")!;
      writeFileSync(join(f.root, "font_b.woff2"), "live changed"); writeFileSync(join(f.root, "font_c.woff2"), "new font");
      let read: readonly string[] = [];
      f.input.prepareResources = async (_s, bindings, _u, req) => { read = req.freshFontIds!; return { bindings, fonts: read.map(f.font), resolveMedia: f.input.resolveMedia }; };
      const r = await f.change([{ op: "fonts", itemIds: ["font_b", "font_c"] }, { op: "class", page: "index", stashId: f.id("p"), add: ["font-f2"], remove: ["font-sans"] }]);
      expect([read, r.result.bindings.fonts!.families, r.result.bindings.fonts!.faces.find((x) => x.family === "font_a"), readFileSync(join(f.input.mediaDir, kept.src.slice(6)), "utf8"), r.css.includes('--font-display: "font_b"')]).toEqual([["font_c"], ["font_b", "font_c"], undefined, "font_b", true]);
      expect(r.result.bindings.fonts!.faces).toContainEqual(kept);
    }, undefined, [], ["font_a", "font_b"]);
    await withFixture('<section><h1 class="font-f2">Heading</h1></section>', async (f) => {
      await f.refuse([{ op: "fonts", itemIds: ["font_a"] }], "no_effect");
      const r = await f.change([{ op: "fonts", itemIds: ["font_a"] }, { op: "class", page: "index", stashId: f.id("h1"), remove: ["font-f2"], add: ["font-display"] }]);
      expect([r.html.includes("font-display"), r.result.bindings.fonts!.faces.map((x) => x.family)]).toEqual([true, ["font_a"]]);
    }, undefined, [], ["font_a", "font_b"]);
    await withFixture("<section><h1>Heading</h1></section>", async (f) => {
      const ids = ["font_1", "font_2", "font_3"];
      const sources: SiteFontSource[] = ids.map((id) => ({ itemId: id, family: id, files: Array.from({ length: 4 }, (_, i) => { const file = join(f.root, `${id}-${i}.woff2`); writeFileSync(file, id + i); return { file, format: "woff2" as const, style: "normal" as const, variable: false, weight: String(100 + i * 100) }; }) }));
      const def = join(f.root, "default.woff2"); writeFileSync(def, "default");
      f.input.defaultFont = { file: def, family: "Default" }; f.input.fonts = sources;
      await expect(writeSiteChange({ ...f.input, ops: [{ op: "fonts", itemIds: ids }] })).rejects.toThrow(/more than 12 font files/);
      expect(existsSync(f.input.outDir)).toBe(false);
      sources[2]!.files.pop();
      const r = await f.change([{ op: "fonts", itemIds: ids }]);
      expect([r.result.bindings.fonts!.faces.length, r.html]).toEqual([12, f.input.current[0]!.html]);
    });
    await withFixture("<section><h1>Heading</h1></section>", async (f) => {
      writeFileSync(join(f.input.mediaDir, f.input.bindings!.fonts!.faces[0]!.src.slice(6)), Buffer.alloc(50000));
      const fresh = f.font("font_new"); writeFileSync(fresh.files[0]!.file, "new");
      f.input.fonts = [fresh]; f.input.maxBytes = 12000;
      expect((await f.change([{ op: "fonts", itemIds: ["font_new"] }])).result.bytes).toBeLessThan(12000);
    }, undefined, [], ["font_old"]);
    for (const rev of [false, true]) {
      await withFixture("<section><h1>Heading</h1></section>", async (f) => {
        const font = f.font("font_b"); writeFileSync(font.files[0]!.file, "new"); f.input.fonts = [font];
        const ops: SiteWriteOp[] = [{ op: "class", page: "index", stashId: f.id("h1"), add: ["font-f2"] }, { op: "fonts", itemIds: ["font_a", "font_b"] }];
        expect((await f.change(rev ? ops.reverse() : ops)).css).toContain("--font-f2");
      }, undefined, [], ["font_a"]);
    }
    await withFixture('<section><h1 class="bg-p1">Heading</h1></section>', async (f) => {
      await f.refuse([{ op: "palette", colors: ["#ABCDEF"] }, { op: "palette", colors: ["#123456"] }], "collision", 1);
      await f.refuse([{ op: "fonts", itemIds: ["font_b"] }, { op: "fonts", itemIds: ["font_a"] }], "collision", 1);
      f.input.bindings!.fonts!.itemIds.reverse();
      await f.refuse([{ op: "fonts", itemIds: ["font_b"] }], "needs_rebuild");
    }, undefined, [], ["font_a", "font_b"]);
    await withFixture("<section><h1>Heading</h1></section>", async (f) => {
      const faces = f.input.bindings!.fonts!.faces; faces.push({ ...faces[0]!, src: "media/f-missing.woff2" });
      const fresh = f.font("font_b"); writeFileSync(fresh.files[0]!.file, "new"); f.input.fonts = [f.font("font_a"), fresh];
      await f.refuse([{ op: "fonts", itemIds: ["font_a", "font_b"] }], "needs_rebuild");
    }, undefined, [], ["font_a"]);
  });

  const acceptPairs: [string, string][] = [
    ["-translate-x-1/2", "-translate-y-1/2"], ["scale-x-110", "scale-y-110"], ["tabular-nums", "slashed-zero"], ["touch-pan-x", "touch-pan-y"],
    ["border-spacing-x-2", "border-spacing-y-2"], ["ordinal", "tabular-nums"], ["touch-pan-x", "touch-pinch-zoom"], ["backdrop-blur-sm", "backdrop-grayscale"],
    ["rotate-x-12", "rotate-y-12"], ["skew-x-3", "skew-y-3"], ["ring-2", "shadow-lg"], ["ring-2", "ring-red-500"], ["shadow-lg", "inset-shadow-sm"],
    ["ring-2", "inset-ring-2"], ["from-red-500", "via-blue-500"], ["from-red-500", "to-blue-500"], ["blur-sm", "grayscale"], ["drop-shadow-lg", "blur-sm"],
    ["divide-x-2", "divide-y-2"], ["divide-x-2", "divide-x-reverse"], ["space-x-4", "space-y-4"], ["mx-4", "my-2"], ["rounded-lg", "rounded-t-none"],
    ["text-lg", "text-red-500"], ["space-x-4", "space-x-reverse"], ["space-y-4", "space-y-reverse"], ["divide-x", "divide-x-reverse"], ["divide-y", "divide-y-reverse"],
    ["border-2", "border-dashed"], ["outline-2", "outline-dashed"], ["ring-2", "ring-inset"], ["border-2", "border-solid"],
  ];
  const refusePairs: [string, string][] = [
    ["normal-nums", "tabular-nums"], ["normal-nums", "ordinal"], ["translate-none", "translate-x-4"], ["[translate:10px]", "translate-x-4"],
    ["scale-none", "scale-x-90"], ["scale-110", "scale-z-90"], ["touch-auto", "touch-pan-x"], ["touch-none", "touch-pan-y"], ["touch-manipulation", "touch-pinch-zoom"],
    ["translate-x-4", "translate-none"], ["transform-none", "rotate-x-12"], ["transform-none", "skew-x-3"], ["blur-sm", "filter-none"], ["bg-linear-to-r", "bg-none"],
    ["border-dashed", "border-dotted"], ["border-2", "border-4"], ["-translate-x-1/2", "-translate-x-1/3"], ["translate-x-1/2", "translate-x-full"],
    ["-translate-x-1/2", "translate-x-1/2"], ["translate-x-4", "translate-x-[10px]"], ["scale-x-110", "scale-x-125"], ["scale-110", "scale-x-90"],
    ["scale-110", "scale-y-125"], ["translate-1/2", "translate-y-1/3"], ["rotate-3", "rotate-6"], ["skew-3", "skew-x-6"], ["tabular-nums", "proportional-nums"],
    ["lining-nums", "oldstyle-nums"], ["diagonal-fractions", "stacked-fractions"], ["touch-pan-x", "touch-pan-left"], ["border-spacing-x-2", "border-spacing-x-4"],
    ["border-spacing-2", "border-spacing-x-4"], ["border-spacing-2", "border-spacing-y-4"], ["ring-2", "ring-4"], ["shadow-lg", "shadow-none"],
    ["bg-linear-to-r", "bg-radial"], ["from-red-500", "from-blue-500"], ["blur-sm", "blur-lg"], ["backdrop-blur-sm", "backdrop-blur-lg"],
    ["divide-x-2", "divide-x-4"], ["space-x-4", "space-x-8"], ["font-bold", "font-semibold"], ["translate-x-1", "translate-x-2"],
  ];
  const pairCases: ["accept" | "refuse", string, string][] = [
    ...acceptPairs.flatMap(([a, b]) => ["", "md:"].map((p) => ["accept", p + a, p + b] as ["accept", string, string])),
    ...refusePairs.flatMap(([a, b]) => ["", "md:"].map((p) => ["refuse", p + a, p + b] as ["refuse", string, string])),
    ["accept", "md:translate-x-1", "translate-x-2"], ["refuse", "hover:scale-110", "hover:scale-x-90"],
  ];
  it.each(pairCases)("conflict table: %s %s + %s", (expected, have, add) =>
    withFixture(`<section><div class="${have}">Target</div></section>`, async (f) => {
      const op: SiteWriteOp = { op: "class", page: "index", stashId: f.id("div"), add: [add] };
      if (expected === "refuse") await f.refuse([op], "class_conflict");
      else expect((await f.change([op])).html).toContain(`class="${have} ${add}"`);
    }));

  it.each([
    ["bg-[#ABCDEF] drop-shadow-[0_8px_30px_#ABCDEF]", "#ABCDEF"], ["text-shadow-[0_8px_30px_#ABCDEF]", "#ABCDEF"],
    ["[box-shadow:0_8px_30px_#ABCDEF]", "#ABCDEF"], ["[text-shadow:0_8px_30px_#ABCDEF]", "#ABCDEF"],
    ["drop-shadow-[#ABCDEF]", "#ABCDEF"], ["text-shadow-[#ABCDEF]", "#ABCDEF"],
    ["bg-[#AABBCC] drop-shadow-[0_8px_30px_#abc]", "#AABBCC"], ["bg-[#AABBCC] [text-shadow:0_1px_#abcf]", "#AABBCC"],
    ["bg-[#abc] [text-shadow:0_1px_#aabbccff]", "#AABBCC"], ["bg-[#ABCDEF] drop-shadow-[0_8px_30px_#AbCdEf80]", "#ABCDEF"],
  ])("V2 refuses recolor whose colour stays in %s", (cls, from) =>
    withFixture(`<section><p class="${cls}">Hi</p></section>`, (f) => f.refuse([{ op: "text", page: "index", stashId: f.id("p"), text: "Hey" }, { op: "palette", recolor: [{ from, to: "#445566" }] }], "bad_value", 1)));

  it.skipIf(!testChromium())("a value too long for one class draws the same once its parts have their own names", async () => {
    // Three values from pages the agent built, each too long as one class: layered pictures, a drawn outline and a moving corner.
    const values = [
      { prop: "background-image", parts: ["radial-gradient(25px 16px at 26px 50%,#D90429 95%,transparent)", "radial-gradient(25px 16px at 78px 50%,#fff 95%,transparent)", "linear-gradient(transparent 15px,#0A1F1E 15px,#0A1F1E 19px,transparent 19px)"], whole: "@,@,@" },
      { prop: "clip-path", parts: ["line to 100% 0%,line to 100% 63%,curve to 74% 75% with 90% 85% / 85% 54%", "curve to 44% 82% with 64% 98% / 55% 65%,curve to 14% 88% with 33% 96% / 23% 63%", "curve to 0% 100% with 8% 100% / 3% 90%,close"], whole: "shape(from 0% 0%,@,@,@)" },
      { prop: "border-radius", parts: ["calc((3 + var(--a)*2 + var(--b)*15)*var(--u))", "calc((3.5 + var(--a)*21.5 - var(--b)*17)*var(--u))"], whole: "50% / @ @ @ @" },
    ];
    const css = (v: string) => v.replaceAll(" ", "_"), fill = (whole: string, part: (i: number) => string, n: number) => { let i = 0; return whole.replaceAll("@", () => part(n === 2 ? Math.floor(i++ / 2) : i++)); };
    const long = values.map((v) => `[${v.prop}:${css(fill(v.whole, (i) => v.parts[i]!, v.parts.length))}]`);
    const split = values.map((v) => [...v.parts.map((p, i) => `[--p${i}:${css(p)}]`), `[${v.prop}:${css(fill(v.whole, (i) => `var(--p${i})`, v.parts.length))}]`].join(" "));
    expect(long.every((c) => c.length > 160)).toBe(true);
    const browser = await launchSiteBrowser();
    try {
      await withFixture(`<section class="[--a:0.4] [--b:0.7] [--u:1px]">${split.map((c) => `<p class="h-40 w-80 ${c}">x</p>`).join("")}</section>`, async (f) => {
        const tab = await browser.newPage();
        await tab.goto("file://" + join(f.root, "r1", "index.html"));
        const got = await tab.evaluate(`(${JSON.stringify(values.map((v) => ({ prop: v.prop, whole: fill(v.whole, (i) => v.parts[i]!, v.parts.length) })))}).map((v, i) => {
          const el = document.querySelectorAll("p")[i], bare = el.cloneNode(true); bare.className = "h-40 w-80"; el.after(bare); const none = getComputedStyle(bare).getPropertyValue(v.prop);
          bare.style.setProperty(v.prop, v.whole); const want = getComputedStyle(bare).getPropertyValue(v.prop), have = getComputedStyle(el).getPropertyValue(v.prop); bare.remove(); return { same: want === have, drawn: have !== none };
        })`);
        expect(got).toEqual(values.map(() => ({ same: true, drawn: true })));
      });
    } finally { await browser.close(); }
  }, 30_000);
  it.skipIf(!testChromium())("computed heading sizes across breakpoints and bound font families in Chromium", async () => {
    const browser = await launchSiteBrowser();
    try {
      const html = '<section><h1 class="font-serif text-5xl md:text-7xl leading-[1.05] max-w-3xl">Hello</h1><h2 class="text-3xl min-[1200px]:max-[1800px]:text-5xl">Stacked</h2></section>';
      await withFixture(html, async (f) => withFixture(html, async (mobile) => {
        const ch = await f.change([{ op: "class", page: "index", stashId: f.id("h1"), remove: ["text-5xl", "md:text-7xl"], add: ["text-6xl", "md:text-8xl"] }, { op: "class", page: "index", stashId: f.id("h2"), remove: ["text-3xl", "min-[1200px]:max-[1800px]:text-5xl"], add: ["text-4xl", "min-[1200px]:max-[1800px]:text-6xl"] }]);
        expect(ch.html).toContain("font-serif leading-[1.05] max-w-3xl");
        await mobile.change([{ op: "class", page: "index", stashId: mobile.id("h1"), remove: ["text-5xl"], add: ["text-6xl"] }]);
        const tab = await browser.newPage();
        const sizes = async (dir: string, tag = "h1") => {
          const out: number[] = [];
          for (const width of [1440, 820, 390]) { await tab.setViewportSize({ width, height: 800 }); await tab.goto("file://" + join(dir, "index.html")); out.push(await tab.evaluate(`parseFloat(getComputedStyle(document.querySelector("${tag}")).fontSize)`) as number); }
          return out;
        };
        const [before, after, baseOnly, sb, sa] = [await sizes(join(f.root, "r1")), await sizes(f.input.outDir), await sizes(mobile.input.outDir), await sizes(join(f.root, "r1"), "h2"), await sizes(f.input.outDir, "h2")];
        expect([after.every((x, i) => x > before[i]!), sa.every((x, i) => x > sb[i]!), baseOnly[0], baseOnly[1], baseOnly[2]! > before[2]!]).toEqual([true, true, before[0], before[1], true]);
      }));
      await withFixture('<section><h1>Heading</h1><p class="font-sans">Body</p><span class="font-serif">Serif</span></section>', async (f) => {
        const face = join(import.meta.dirname, "../../../apps/web/node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2");
        expect(existsSync(face)).toBe(true);
        f.input.fonts = ["Display New", "Body New"].map((family, i) => ({ itemId: "font_" + i, family, files: [{ file: face, format: "woff2", style: "normal", variable: true }] }));
        const r = await f.change([{ op: "fonts", itemIds: ["font_0", "font_1"] }]);
        expect(r.html).toBe(f.input.current[0]!.html);
        const tab = await browser.newPage();
        const fam = async (dir: string) => { await tab.goto("file://" + join(dir, "index.html")); return tab.evaluate(`(async()=>{await document.fonts.ready;return ["h1","p","span"].map(tag=>getComputedStyle(document.querySelector(tag)).fontFamily)})()`) as Promise<string[]>; };
        const [before, after] = [await fam(join(f.root, "r1")), await fam(f.input.outDir)];
        expect([after[0]!.includes('"Display New"'), after[1]!.includes('"Body New"'), after[0] !== before[0], after[1] !== before[1], after[2]]).toEqual([true, true, true, true, before[2]]);
      });
    } finally { await browser.close(); }
  }, 30_000);
});

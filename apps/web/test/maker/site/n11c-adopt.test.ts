/**
 * N11c: rows for built sections (pure helper). A site built from chat or frames has built sections and no plan rows;
 * "Add them" appends one row per keyed section of page "index" without one, in built order, and carries the built
 * style over only where the plan has none.
 */
import { SITE_SECTIONS_MAX, SITE_SPEC_KEPT_WARNINGS, SitePlanSchema, type SitePlan, type SitePlanSection, type SiteState, type SiteVersion } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { adoptBuiltSections, buildMessage, BUILT_PALETTE_TITLE, builtScrollRole, builtWithoutRows, rebuildMessage, specDescribesPages, typeFromKey } from "@/maker/site/plan";

type Spec = NonNullable<SiteState["spec"]>;
const sec = (key: string | undefined, name: string) => ({ ...(key ? { key } : {}), name, html: `<section>${name}</section>` });
const spec = (sections: ReturnType<typeof sec>[], extra: Partial<Spec> = {}): Spec => ({
  title: "Site",
  lang: "en",
  palette: ["#111111", "#EEEEEE", "#C0FFEE"],
  fontItemIds: ["font-a", "font-b"],
  mode: "scroll",
  header: { html: "<nav>Site</nav>" },
  footer: { html: "<p>Bye</p>" },
  pages: [
    { path: "index", title: "Home", sections },
    { path: "about", title: "About", sections: [sec("story", "Story")] },
  ],
  ...extra,
});
const SIX = [sec("hero", "Hero"), sec("gallery", "Work"), sec("about", "About"), sec("services", "Services"), sec("quote", "Quote"), sec("contact", "Contact")];
const empty = (): SitePlan => ({ sections: [], palette: null, fontItemIds: [], mode: "static" });
const row = (key: string, extra: Partial<SitePlanSection> = {}): SitePlanSection => ({ key, type: "text", name: key, brief: "", refs: [], ...extra });
/** Every result must be a plan the PUT route accepts. */
const valid = (p: SitePlan) => {
  expect(SitePlanSchema.parse(p)).toEqual(p);
  expect(new Set(p.sections.map((s) => s.key)).size).toBe(p.sections.length);
  return p;
};

describe("typeFromKey", () => {
  it.each([
    ["hero", "hero"],
    ["text-2", "text"],
    ["gallery-10", "gallery"],
    ["footer", "footer"],
    ["cta-3", "cta"],
    ["intro", "text"],
    ["hero-x", "text"],
    ["hero-2-3", "text"],
    ["heroes", "text"],
    ["contact", "text"],
  ])("%s -> %s", (key, type) => expect(typeFromKey(key)).toBe(type));
});

describe("builtWithoutRows", () => {
  it("lists the keyed sections of page index without a row, in built order; never another page, the shared parts, an unkeyed or a repeated key", () => {
    const s = spec([sec("hero", "Hero"), sec(undefined, "Legacy"), sec("work", "Work"), sec("work", "Work again"), sec("story", "Not here")]);
    expect(builtWithoutRows(empty(), s)).toEqual({ missing: [{ key: "hero", name: "Hero" }, { key: "work", name: "Work" }, { key: "story", name: "Not here" }], fit: 3 });
    expect(builtWithoutRows({ ...empty(), sections: [row("work")] }, s).missing.map((m) => m.key)).toEqual(["hero", "story"]);
    // Page "about" also has "story": only page index counts.
    expect(builtWithoutRows(empty(), spec([sec("hero", "Hero")])).missing.map((m) => m.key)).toEqual(["hero"]);
    expect(builtWithoutRows(empty(), null)).toEqual({ missing: [], fit: 0 });
    expect(builtWithoutRows(empty(), { ...spec(SIX), pages: [{ path: "about", title: "About", sections: [sec("story", "Story")] }] }).missing).toEqual([]);
  });

  it("names an empty or blank built name by its key; trims the ends and keeps interior spaces", () => {
    expect(builtWithoutRows(empty(), spec([sec("intro", ""), sec("hero", "   "), sec("work", "  Selected   work ")])).missing).toEqual([
      { key: "intro", name: "intro" },
      { key: "hero", name: "hero" },
      { key: "work", name: "Selected   work" },
    ]);
    expect(builtWithoutRows(empty(), spec([sec("work", "Selected  work")])).missing[0]!.name).toBe("Selected  work");
    expect(builtWithoutRows(empty(), spec([sec("long", "x".repeat(120))])).missing[0]!.name).toBe("x".repeat(80));
  });
});

describe("adoptBuiltSections", () => {
  it("no rows: one row per built section in built order, with the built style", () => {
    const out = valid(adoptBuiltSections(empty(), spec(SIX)));
    expect(out.sections).toEqual([
      row("hero", { type: "hero", name: "Hero" }),
      row("gallery", { type: "gallery", name: "Work" }),
      row("about", { type: "text", name: "About" }),
      row("services", { type: "text", name: "Services" }),
      row("quote", { type: "quote", name: "Quote" }),
      row("contact", { type: "text", name: "Contact" }),
    ]);
    expect(out.palette).toEqual({ itemId: null, title: BUILT_PALETTE_TITLE, hexes: ["#111111", "#EEEEEE", "#C0FFEE"] });
    expect(out.fontItemIds).toEqual(["font-a", "font-b"]);
    expect(out.mode).toBe("scroll");
  });

  it("some rows: appends the missing ones after them in built order; the old rows stay as they were", () => {
    const old = [row("contact", { type: "cta", name: "Write to us", brief: "Short", refs: [{ itemId: "img-1", role: "background" }] }), row("hero", { type: "hero", name: "Top" })];
    const before: SitePlan = { ...empty(), sections: old };
    const out = valid(adoptBuiltSections(before, spec(SIX)));
    expect(out.sections[0]).toBe(old[0]);
    expect(out.sections[1]).toBe(old[1]);
    expect(out.sections.slice(2).map((s) => s.key)).toEqual(["gallery", "about", "services", "quote"]);
    expect(before.sections).toEqual(old); // the input is not changed
  });

  it("all present: the same plan back (no PUT)", () => {
    const p: SitePlan = { ...empty(), sections: SIX.map((s) => row(s.key!)) };
    expect(adoptBuiltSections(p, spec(SIX))).toBe(p);
    const e = empty();
    expect(adoptBuiltSections(e, null)).toBe(e);
  });

  it("legacy unkeyed sections and the shared header and footer get no row", () => {
    const out = valid(adoptBuiltSections(empty(), spec([sec(undefined, "Old"), sec("hero", "Hero"), sec(undefined, "Older")])));
    expect(out.sections.map((s) => s.key)).toEqual(["hero"]);
    expect(out.sections.some((s) => /header|footer/.test(s.key))).toBe(false);
  });

  it("a key already in the plan, or repeated in the build, is added once at most", () => {
    const out = valid(adoptBuiltSections({ ...empty(), sections: [row("hero")] }, spec([sec("hero", "Hero"), sec("work", "Work"), sec("work", "Work 2")])));
    expect(out.sections.map((s) => s.key)).toEqual(["hero", "work"]);
    expect(out.sections[1]!.name).toBe("Work");
  });

  it("an empty name becomes the key", () => {
    expect(valid(adoptBuiltSections(empty(), spec([sec("intro", "")]))).sections[0]).toEqual(row("intro", { type: "text", name: "intro" }));
  });

  it("keeps to SITE_SECTIONS_MAX: the first ones that fit are added", () => {
    const old = Array.from({ length: SITE_SECTIONS_MAX - 2 }, (_, i) => row(`text-${i + 2}`));
    const p: SitePlan = { ...empty(), sections: old };
    expect(builtWithoutRows(p, spec(SIX))).toMatchObject({ fit: 2 });
    const out = valid(adoptBuiltSections(p, spec(SIX)));
    expect(out.sections).toHaveLength(SITE_SECTIONS_MAX);
    expect(out.sections.slice(-2).map((s) => s.key)).toEqual(["hero", "gallery"]);
    const full: SitePlan = { ...empty(), sections: Array.from({ length: SITE_SECTIONS_MAX }, (_, i) => row(`text-${i + 2}`)) };
    expect(builtWithoutRows(full, spec(SIX))).toMatchObject({ fit: 0 });
    expect(adoptBuiltSections(full, spec(SIX))).toBe(full); // nothing fits: nothing is written, style included
  });

  describe("style carry-over, only where the plan has none", () => {
    const userPalette = { itemId: "pal-1", title: "Sand", hexes: ["#123456"] };
    it("palette: plan none + built colours -> built; plan set -> kept; built none -> stays none", () => {
      expect(adoptBuiltSections(empty(), spec(SIX)).palette?.title).toBe(BUILT_PALETTE_TITLE);
      expect(adoptBuiltSections({ ...empty(), palette: userPalette }, spec(SIX)).palette).toBe(userPalette);
      expect(valid(adoptBuiltSections(empty(), spec(SIX, { palette: [] }))).palette).toBeNull();
      expect(adoptBuiltSections({ ...empty(), palette: userPalette }, spec(SIX, { palette: [] })).palette).toBe(userPalette);
    });
    it("palette: twelve built colours fit the plan's limit", () => {
      const hexes = Array.from({ length: 12 }, (_, i) => `#0000${(i + 16).toString(16)}`);
      expect(valid(adoptBuiltSections(empty(), spec(SIX, { palette: hexes }))).palette?.hexes).toEqual(hexes);
    });
    it("fonts: plan none + built fonts -> built; plan set -> kept; built none -> stays none", () => {
      expect(adoptBuiltSections(empty(), spec(SIX)).fontItemIds).toEqual(["font-a", "font-b"]);
      expect(adoptBuiltSections({ ...empty(), fontItemIds: ["font-z"] }, spec(SIX)).fontItemIds).toEqual(["font-z"]);
      expect(adoptBuiltSections(empty(), spec(SIX, { fontItemIds: [] })).fontItemIds).toEqual([]);
      expect(adoptBuiltSections({ ...empty(), fontItemIds: ["font-z"] }, spec(SIX, { fontItemIds: [] })).fontItemIds).toEqual(["font-z"]);
    });
    it("mode: copied only when the list had no row", () => {
      expect(adoptBuiltSections(empty(), spec(SIX, { mode: "scroll" })).mode).toBe("scroll");
      expect(adoptBuiltSections({ ...empty(), mode: "scroll" }, spec(SIX, { mode: "static" })).mode).toBe("static");
      expect(adoptBuiltSections({ ...empty(), sections: [row("hero")], mode: "static" }, spec(SIX, { mode: "scroll" })).mode).toBe("static");
      expect(adoptBuiltSections({ ...empty(), sections: [row("hero")], mode: "scroll" }, spec(SIX, { mode: "static" })).mode).toBe("scroll");
    });
  });

  it("the Rebuild message of an adopted section names the given palette and fonts", () => {
    const out = adoptBuiltSections(empty(), spec(SIX, { mode: "static" }));
    const msg = rebuildMessage(out, "gallery", { makeId: "m_x", rev: 3 })!;
    expect(msg).toContain("Section: Gallery / work · name \"Work\" · references: none");
    expect(msg).toContain("Palette: #111111, #EEEEEE, #C0FFEE. Pass it as palette; use bg-p1, text-p2 and so on.");
    expect(msg).toContain("Fonts: font-a (font-f1, display), font-b (font-f2, text). Pass them as fontItemIds.");
    expect(msg).not.toContain("choose one from the references");
    expect(msg).not.toContain("the default (Inter)");
  });

  it("the Build message of adopted rows passes the palette as given", () => {
    const msg = buildMessage(adoptBuiltSections(empty(), spec(SIX, { mode: "static" })), { frameId: "f1", title: "Site" });
    expect(msg).toContain('Pass direction with refs [], palette.source "given"');
  });
});

describe("builtScrollRole", () => {
  it.each([
    ['<section data-sc-act="pin" data-sc-span="2"><div data-sc-stage>Content</div></section>', "pin"],
    ["<section class='a' data-sc-act='scrub'>x</section>", "scrub"],
    ["  <div data-sc-act=flow>x</div>", "flow"],
    ['<section data-sc-act=" pin ">x</section>', "pin"],
    ['<section data-sc-act="pin"><p>Example data-sc-act=flow</p></section>', "pin"],
    ['<!-- introduction -->\n<section data-sc-act="pin">Story</section>', "pin"],
  ])("root act %s -> %s", (html, role) => expect(builtScrollRole(html)).toBe(role));
  it.each([
    ["<section>x</section>", "absent"],
    ['<section data-sc-act="pan">x</section>', "unsupported pan"],
    ['<section data-sc-act="pin" data-sc-act="scrub">x</section>', "two acts on the root"],
    ['<section data-sc-act="pin"><div data-sc-act="scrub">x</div></section>', "a second act on a child"],
    ['<section><div data-sc-act="pin">x</div></section>', "an act on a child only"],
    ['<section data-sc-act="">x</section>', "empty"],
    ['<section data-label="data-sc-act=pin">x</section>', "text inside another attribute"],
    ['<section title="Example data-sc-act=pin">Story</section>', "words inside a spaced attribute value"],
    ['<section data-sc-act="PIN">x</section>', "a spelling the builder refuses"],
    ['intro <section data-sc-act="pin">x</section>', "text before the root"],
    ["", "no html"],
  ])("%s -> null (%s)", (html) => expect(builtScrollRole(html)).toBeNull());
});

describe("adoptBuiltSections scroll role", () => {
  const acted = (key: string, act: string) => ({ key, name: key, html: `<section data-sc-act="${act}" data-sc-span="2"><div data-sc-stage>Content</div></section>` });
  it("a new row takes the root act of its built section in scroll mode; pan, none and static mode leave it unset", () => {
    const s = spec([acted("hero", "pin"), acted("gallery", "pan"), sec("about", "About"), acted("quote", "flow")]);
    const out = valid(adoptBuiltSections(empty(), s));
    expect(out.sections.map((r) => [r.key, r.scrollRole])).toEqual([["hero", "pin"], ["gallery", undefined], ["about", undefined], ["quote", "flow"]]);
    expect("scrollRole" in out.sections[1]!).toBe(false);
    expect(valid(adoptBuiltSections(empty(), { ...s, mode: "static" })).sections.every((r) => !("scrollRole" in r))).toBe(true);
  });
  it("existing rows keep their own role or none", () => {
    const s = spec([acted("hero", "pin"), acted("quote", "scrub")]);
    const out = valid(adoptBuiltSections({ ...empty(), sections: [row("hero")] }, s));
    expect(out.sections[0]).toEqual(row("hero"));
    expect(out.sections[1]!.scrollRole).toBe("scrub");
  });
  it("the build and rebuild messages carry the copied act", () => {
    const plan = valid(adoptBuiltSections(empty(), spec([acted("hero", "pin")])));
    expect(buildMessage(plan, { frameId: "f1", title: "Site" })).toContain("scroll act pin");
    expect(rebuildMessage(plan, "hero", { makeId: "m_x", rev: 3 })).toContain("scroll act pin");
  });
});

describe("specDescribesPages", () => {
  const v = (rev: number, kind: SiteVersion["kind"], extra: Partial<SiteVersion> = {}) =>
    ({ rev, kind, createdAt: "2026-12-01T00:00:00.000Z", note: "", pages: [], bytes: 1, fromRev: null, warnings: [], source: "spec", ...extra }) as SiteVersion;
  const st = (rev: number, versions: SiteVersion[]) => ({ rev, versions, spec: spec(SIX) }) as unknown as SiteState;
  it("a build is trusted; edits walk back to it", () => {
    expect(specDescribesPages(st(1, [v(1, "build")]))).toBe(true);
    expect(specDescribesPages(st(3, [v(1, "build"), v(2, "edit"), v(3, "edit")]))).toBe(true);
  });
  it("an ordinary restore of a build is trusted; a kept-spec restore is not", () => {
    expect(specDescribesPages(st(3, [v(1, "build"), v(2, "build"), v(3, "restore", { fromRev: 1 })]))).toBe(true);
    const kept = SITE_SPEC_KEPT_WARNINGS[0]!;
    expect(specDescribesPages(st(3, [v(1, "build"), v(2, "build"), v(3, "restore", { fromRev: 1, warnings: [kept] })]))).toBe(false);
    expect(specDescribesPages(st(4, [v(1, "build"), v(2, "build"), v(3, "restore", { fromRev: 1, warnings: [kept] }), v(4, "edit")]))).toBe(false);
  });
  it("a missing version is not trusted", () => {
    expect(specDescribesPages(st(2, [v(2, "edit")]))).toBe(false);
    expect(specDescribesPages(st(0, []))).toBe(false);
  });
  it("a copy of an edited site is trusted when its source was verified (audit 3, astra-maker-site-r1-6)", () => {
    const copiedFrom = { makeId: `m_${"a".repeat(32)}`, rev: 4 };
    expect(specDescribesPages(st(1, [v(1, "edit", { copiedFrom, specSync: true })]))).toBe(true);
    expect(specDescribesPages(st(2, [v(1, "edit", { copiedFrom, specSync: true }), v(2, "edit")]))).toBe(true);
    // An unverified source stays untrusted: the copy cannot walk back to the source's build.
    expect(specDescribesPages(st(1, [v(1, "edit", { copiedFrom })]))).toBe(false);
  });
});

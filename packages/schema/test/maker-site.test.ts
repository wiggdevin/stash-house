import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  SITE_ALLOWED_ATTRS, SITE_ANCHOR_ID, SITE_DIRECTION_PATTERN_MAX, SITE_DIRECTION_REFS_MAX, SITE_DIRECTION_SKIP_MAX,
  SITE_DIRECTION_TYPE_MAX, SITE_MAKER_TOOL_INPUTS, SiteBuildRequestSchema, SiteChangeRequestSchema,
  SiteHostMessageSchema, SitePlanSchema, SitePreviewKeyMessageSchema, SitePreviewMessageSchema,
  SiteRestoreInputSchema, SiteSpecSchema, SiteStoredSpecSchema, SiteVersionSchema, SiteWriteOpSchema,
  siteBuildInputProblems,
} from "../src";
import { bad, ok } from "./_helpers";

const sec = (name: string, key?: string) => ({ name, html: `<p>${name}</p>`, ...(key ? { key } : {}) });
const page = (path: string, sections: ReturnType<typeof sec>[]) => ({ path, title: path, sections });
const baseSpec = { title: "S", palette: [], fontItemIds: [], pages: [page("index", [sec("A")])] };

describe("site maker schemas and multi-page rules", () => {
  it("validates build requests, preview/key/host messages, versions, restore and plan scrollRole", () => {
    ok(SiteBuildRequestSchema, { source: "spec", spec: baseSpec });
    ok(SiteBuildRequestSchema, { source: "canvas", expectRev: 2 });
    bad(SiteBuildRequestSchema, { source: "canvas", script: "x" });
    bad(SiteBuildRequestSchema, { source: "spec", spec: { ...baseSpec, pages: [{ ...baseSpec.pages[0], path: "../x" }] } });

    const msg = { type: "stash-site-select", stashId: "s0001", rect: { x: 0, y: 0, width: 10, height: 10 }, text: "Hi", tag: "h1", editable: true, href: null, alt: null };
    ok(SitePreviewMessageSchema, msg); bad(SitePreviewMessageSchema, { ...msg, stashId: 'x"]' }); bad(SitePreviewMessageSchema, { ...msg, tag: "<img>" });
    ok(SitePreviewKeyMessageSchema, { type: "stash-site-key", key: "undo" });
    ok(SitePreviewKeyMessageSchema, { type: "stash-site-key", key: "zoom-exit" });
    bad(SitePreviewKeyMessageSchema, { type: "stash-site-key", key: "zoom-exit", deltaY: 4 });
    bad(SitePreviewKeyMessageSchema, { type: "stash-site-key", key: "Enter" });
    ok(SiteHostMessageSchema, { type: "stash-site-highlight", stashId: null });
    ok(SiteRestoreInputSchema, { rev: 3, restoreRev: 1 }); bad(SiteRestoreInputSchema, { rev: 3, restoreRev: 0 });
    ok(SiteVersionSchema, { rev: 1, kind: "build", createdAt: "t", note: "Built", pages: [], bytes: 1, fromRev: null, warnings: [] });

    const s = { key: "hero", type: "hero", name: "Hero" };
    expect(SitePlanSchema.parse({ sections: [s] }).sections[0]!.scrollRole).toBeUndefined();
    expect(SitePlanSchema.parse({ sections: [{ ...s, scrollRole: "scrub" }] }).sections[0]!.scrollRole).toBe("scrub");
    bad(SitePlanSchema, { sections: [{ ...s, scrollRole: "pan" }] });
  });

  it("checks stored compat, siteBuildInputProblems, shared header/footer and anchor ids", () => {
    const dupStored = { ...baseSpec, pages: [page("index", [sec("A", "hero"), sec("B", "hero")]), page("index", [sec("C")])] };
    const parsed = SiteSpecSchema.parse(dupStored);
    expect([parsed.header, parsed.footer]).toEqual([undefined, undefined]);

    const mk = (pages: ReturnType<typeof page>[], extra: Record<string, unknown> = {}) => SiteSpecSchema.parse({ ...baseSpec, pages, ...extra });
    expect(siteBuildInputProblems(mk([page("index", [sec("A", "hero"), sec("B")]), page("contact", [sec("C", "form"), sec("D")])]))).toEqual([]);
    expect(siteBuildInputProblems(mk([page("index", [sec("A")]), page("about", [sec("B")]), page("about", [sec("C")])]))[0]).toMatch(/path "about" is used by two pages/);
    const cross = siteBuildInputProblems(mk([page("index", [sec("A", "intro")]), page("contact", [sec("B", "intro")])]));
    expect(cross).toHaveLength(1); expect(cross[0]).toMatch(/key "intro".*"index".*"contact"/);
    expect(siteBuildInputProblems(mk([page("index", [sec("A", "intro"), sec("B", "intro")])]))[0]).toMatch(/key "intro" is used twice on page "index"/);

    const full = Array.from({ length: 23 }, (_, i) => sec(`S${i}`));
    expect(siteBuildInputProblems(mk([page("index", full)], { header: { html: "<nav>x</nav>" } }))).toEqual([]);
    expect(siteBuildInputProblems(mk([page("index", full)], { header: { html: "<nav>x</nav>" }, footer: { html: "<p>f</p>" } }))[0]).toMatch(/page "index" has 25 sections with the shared header and footer; at most 24/);

    ok(SiteSpecSchema, { ...baseSpec, header: { html: "<nav></nav>" }, footer: { html: "<p>f</p>" } });
    bad(SiteSpecSchema, { ...baseSpec, header: { html: "x".repeat(40_001) } });
    bad(SiteSpecSchema, { ...baseSpec, header: { html: "<nav></nav>", key: "h" } });
    bad(SiteSpecSchema, { ...baseSpec, footer: { html: "" } });
    ok(SITE_MAKER_TOOL_INPUTS.build_site, { title: "S", pages: baseSpec.pages, header: { html: "<nav></nav>" }, footer: { html: "<p>f</p>" } });
    bad(SITE_MAKER_TOOL_INPUTS.build_site, { title: "S", pages: baseSpec.pages, header: { html: "x".repeat(40_001) } });

    expect((SITE_ALLOWED_ATTRS as readonly string[]).includes("id")).toBe(true);
    for (const a of ["anchor-a", "anchor-contact-form", `anchor-${"a".repeat(32)}`]) expect(SITE_ANCHOR_ID.test(a), a).toBe(true);
    for (const a of ["anchor-", "anchor--x", "Anchor-x", "anchor-X", "contact", "anchor-x y", `anchor-${"a".repeat(33)}`, "anchor-x\n", "section-1"]) expect(SITE_ANCHOR_ID.test(a), a).toBe(false);
  });
});

describe("targeted style operation schemas", () => {
  const target = { page: "index", stashId: "s0001" };
  const pair = { from: "#123456", to: "#ABCDEF" };
  const c16 = Array.from({ length: 16 }, (_, i) => `p-${i}`);
  it.each([
    { op: "class", ...target, add: ["p-4"] }, { op: "class", ...target, remove: ["p-4"] }, { op: "class", ...target, add: c16, remove: c16 },
    { op: "palette", colors: ["#123456"] }, { op: "palette", recolor: [pair] }, { op: "palette", colors: Array(12).fill("#123456"), recolor: Array(24).fill(pair) },
    { op: "fonts", itemIds: ["font-a"] }, { op: "fonts", itemIds: ["font-a", "font-b", "font-c"] },
    { op: "media", ...target, src: "stash:img-a" }, { op: "media", ...target, src: "stash:img-a#assets[0]" }, { op: "media", ...target, src: "x".repeat(2048) },
  ])("accepts valid op %o", (op) => { ok(SiteWriteOpSchema, op); ok(SiteChangeRequestSchema, { expectRev: 1, ops: [op] }); });

  it.each([
    { op: "class", ...target }, { op: "class", ...target, add: [], remove: [] }, { op: "class", ...target, add: Array(17).fill("p-4") },
    { op: "class", ...target, remove: Array(17).fill("p-4") }, { op: "class", ...target, add: [4] }, { op: "class", page: "index", stashId: "bad", add: ["p-4"] },
    { op: "class", ...target, add: ["p-4"], extra: true }, { op: "palette" }, { op: "palette", colors: [] },
    { op: "palette", colors: Array(13).fill("#123456") }, { op: "palette", colors: ["#123"] }, { op: "palette", colors: ["#12345678"] },
    { op: "palette", recolor: [] }, { op: "palette", recolor: Array(25).fill(pair) }, { op: "palette", recolor: [{ from: "#123456", to: "#123" }] },
    { op: "palette", recolor: [{ ...pair, extra: true }] }, { op: "palette", colors: ["#123456"], extra: true },
    { op: "fonts", itemIds: [] }, { op: "fonts", itemIds: ["a", "b", "c", "d"] }, { op: "fonts", itemIds: [""] }, { op: "fonts", itemIds: ["a"], extra: true },
    { op: "media", ...target }, { op: "media", ...target, src: 42 }, { op: "media", ...target, src: "x".repeat(2049) },
    { op: "media", page: "index", stashId: "bad", src: "stash:img-a" }, { op: "media", ...target, src: "stash:img-a", extra: true },
  ])("refuses invalid op %o", (op) => { bad(SiteWriteOpSchema, op); bad(SiteChangeRequestSchema, { expectRev: 1, ops: [op] }); });
});

describe("build_site direction schema", () => {
  const build = SITE_MAKER_TOOL_INPUTS.build_site;
  const pages = [page("index", [sec("Hero", "hero")])];
  const dir = {
    refs: [{ itemId: "it_a", takes: ["palette", "mood"] }, { itemId: "it_b", skip: "its layout fights the brief" }],
    palette: { source: "derived", from: "it_a" }, typePair: { display: "Fraunces", body: "Inter" },
    spacing: "airy", sections: [{ key: "hero", pattern: "split image hero" }],
  };
  const issues = (d: unknown) => {
    const r = build.safeParse({ title: "Studio", pages, direction: d });
    return r.success ? "" : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("\n");
  };

  it("accepts valid direction, requires all fields, and enforces ref/skip/type/pattern caps", () => {
    expect(issues(dir)).toBe("");
    ok(build, { title: "Studio", pages });
    expect(build.parse({ title: "Studio", pages, direction: dir }).direction).toEqual(dir);
    for (const f of ["refs", "palette", "typePair", "spacing", "sections"] as const) {
      const { [f]: _g, ...rest } = dir;
      expect(issues(rest)).toContain(`direction.${f}`);
    }
    const many = Array.from({ length: SITE_DIRECTION_REFS_MAX + 1 }, (_, i) => ({ itemId: `it_${i}`, takes: ["mood"] }));
    expect(issues({ ...dir, refs: [dir.refs[0], { itemId: "it_a", takes: ["type"] }] })).toBe("");
    expect(issues({ ...dir, refs: many.slice(0, 38), palette: { source: "default" } })).toBe("");
    expect(issues({ ...dir, refs: many, palette: { source: "default" } })).toBe("");
    const over = issues({ ...dir, refs: Array.from({ length: 2001 }, (_, i) => ({ itemId: `it_${i}`, takes: ["mood"] })), palette: { source: "default" } });
    expect(over).toContain("2001"); expect(over).toContain(String(SITE_DIRECTION_REFS_MAX));

    const ref = (r: object) => issues({ ...dir, refs: [r], palette: { source: "default" } });
    expect(ref({ itemId: "it_a" })).toMatch(/direction\.refs\.0\.takes: a ref needs takes/);
    expect(ref({ itemId: "it_a", takes: [] })).toMatch(/direction\.refs\.0\.takes: a ref needs takes/);
    expect(ref({ itemId: "it_a", takes: ["mood"], skip: "not needed" })).toMatch(/direction\.refs\.0\.skip: a ref has takes or skip, never both/);
    expect(ref({ itemId: "it_a", skip: "" })).toMatch(/direction\.refs\.0\.skip: skip needs a reason/);
    expect(ref({ itemId: "it_a", skip: "   " })).toMatch(/direction\.refs\.0\.skip: skip needs a reason/);
    expect(ref({ itemId: "it_a", skip: "x".repeat(SITE_DIRECTION_SKIP_MAX) })).toBe("");
    expect(ref({ itemId: "it_a", skip: "x".repeat(SITE_DIRECTION_SKIP_MAX + 1) })).toBe("");
    expect(ref({ itemId: "it_a", skip: "x".repeat(205) })).toMatch(new RegExp(`205.*${SITE_DIRECTION_SKIP_MAX}`));

    expect(issues({ ...dir, refs: [{ itemId: "it_a", takes: ["colour"] }] })).toMatch(/direction\.refs\.0\.takes\.0/);
    expect(issues({ ...dir, typePair: { display: "D".repeat(SITE_DIRECTION_TYPE_MAX + 1), body: "Inter" } })).toBe("");
    expect(issues({ ...dir, typePair: { display: "Fraunces", body: "B".repeat(SITE_DIRECTION_TYPE_MAX + 1) } })).toBe("");
    expect(issues({ ...dir, typePair: { display: "D".repeat(1005), body: "Inter" } })).toMatch(new RegExp(`direction\\.typePair\\.display.*1005.*${SITE_DIRECTION_TYPE_MAX}`));
    expect(issues({ ...dir, typePair: { display: "Fraunces", body: "B".repeat(1005) } })).toMatch(new RegExp(`direction\\.typePair\\.body.*1005.*${SITE_DIRECTION_TYPE_MAX}`));
    expect(issues({ ...dir, spacing: "huge" })).toMatch(/direction\.spacing/);
    expect(issues({ ...dir, palette: { source: "copied" } })).not.toBe("");
    expect(issues({ ...dir, sections: [{ key: "hero", pattern: "p".repeat(SITE_DIRECTION_PATTERN_MAX) }] })).toBe("");
    expect(issues({ ...dir, sections: [{ key: "hero", pattern: "p".repeat(1005) }] })).toMatch(new RegExp(`1005.*${SITE_DIRECTION_PATTERN_MAX}`));

    expect(Object.keys(SiteSpecSchema.shape).sort()).toEqual(["fontItemIds", "footer", "header", "lang", "mode", "pages", "palette", "title"]);
    const spec = { title: "S", lang: "en", palette: ["#101010", "#FAFAFA80"], fontItemIds: [], pages, mode: "static" };
    ok(SiteSpecSchema, spec); bad(SiteSpecSchema, { ...spec, direction: dir });
    expect(SiteStoredSpecSchema.parse({ title: "S", palette: [], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ name: "A", html: "<p>x</p>", anchor: "s-a" }] }] }).mode).toBe("static");
  });
});

describe("a section name past its limit", () => {
  const long = "Hero, black poster with the headline set in dark grey, static orange rule beside the short motto";
  const change = (op: object) => SITE_MAKER_TOOL_INPUTS.change_site.parse({ frameId: "f1", expectRev: 1, ops: [op] }).ops[0] as { name?: string; html?: string };
  it("is cut at a word, and the HTML sent with it is kept", () => {
    const html = "<p>x</p>", cut = "Hero, black poster with the headline set in dark grey, static orange rule beside";
    expect(long.length).toBeGreaterThan(80);
    expect(change({ op: "section", key: "hero", name: long, html })).toMatchObject({ name: cut, html });
    expect(change({ op: "insert", page: "index", name: long, html, position: { at: "end" } })).toMatchObject({ name: cut, html });
    const built = SITE_MAKER_TOOL_INPUTS.build_site.parse({ title: "S", pages: [{ path: "index", title: "Home", sections: [{ name: long, html }] }] });
    expect(built.pages[0]!.sections[0]).toMatchObject({ name: cut, html });
    expect(SITE_MAKER_TOOL_INPUTS.rebuild_site_section.parse({ makeId: `m_${"a".repeat(32)}`, rev: 1, key: "hero", html, name: long })).toMatchObject({ name: cut, html });
  });
  it("keeps a name that fits, splits no character and still refuses an empty one", () => {
    const named = (name: string) => change({ op: "section", key: "hero", name, html: "<p>x</p>" }).name;
    expect(named(` ${"n".repeat(80)} `)).toBe("n".repeat(80));
    expect(named("n".repeat(90))).toBe("n".repeat(80));
    expect(named(`${"n".repeat(79)}😀 tail`)).toBe("n".repeat(79));
    expect(named("-".repeat(90))).toBe("-".repeat(80));
    // nothing but dashes, then a character that would be split, or a space: still whole, and the same when stored and read again
    for (const name of [`${"-".repeat(79)}😀 tail`, `${"-".repeat(79)} tail`]) { expect(named(name)).toBe("-".repeat(79)); expect(named(named(name)!)).toBe(named(name)); }
    expect(() => named("  ")).toThrow();
  });
  it("still tells the model the limit, and a plan the user wrote is not cut", () => {
    const names = (tool: "build_site" | "change_site" | "rebuild_site_section") => JSON.stringify(z.toJSONSchema(SITE_MAKER_TOOL_INPUTS[tool], { io: "input" })).split('"name":{"type":"string","minLength":1,"maxLength":80}').length - 1;
    expect([names("build_site"), names("change_site"), names("rebuild_site_section")]).toEqual([1, 2, 1]);
    bad(SitePlanSchema, { sections: [{ key: "hero", type: "hero", name: long }] });
  });
});

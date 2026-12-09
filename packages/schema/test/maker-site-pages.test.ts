/** S3a-1: multi-page build input (decisions 1, 4, 5, 6). */
import { describe, expect, it } from "vitest";
import { SITE_ANCHOR_ID, SITE_ALLOWED_ATTRS, SITE_MAKER_TOOL_INPUTS, SiteSpecSchema, siteBuildInputProblems } from "../src";

const sec = (name: string, key?: string) => ({ name, html: `<p>${name}</p>`, ...(key ? { key } : {}) });
const page = (path: string, sections: ReturnType<typeof sec>[]) => ({ path, title: path, sections });
const spec = (pages: ReturnType<typeof page>[], extra: Record<string, unknown> = {}) => SiteSpecSchema.parse({ title: "S", palette: [], fontItemIds: [], pages, ...extra });

describe("stored specs keep loading (decision 1)", () => {
  it("parses a stored spec with a duplicate section key, a duplicate path and no header", () => {
    const stored = { title: "S", palette: [], fontItemIds: [], pages: [page("index", [sec("A", "hero"), sec("B", "hero")]), page("index", [sec("C")])] };
    const parsed = SiteSpecSchema.safeParse(stored);
    expect(parsed.success).toBe(true);
    expect(parsed.data!.header).toBeUndefined();
    expect(parsed.data!.footer).toBeUndefined();
  });
});

describe("build input checks (decision 4)", () => {
  it("accepts unique paths and site-unique keys", () => {
    expect(siteBuildInputProblems(spec([page("index", [sec("A", "hero"), sec("B")]), page("contact", [sec("C", "form"), sec("D")])]))).toEqual([]);
  });

  it("refuses a duplicate path and names it", () => {
    const p = siteBuildInputProblems(spec([page("index", [sec("A")]), page("about", [sec("B")]), page("about", [sec("C")])]));
    expect(p).toHaveLength(1);
    expect(p[0]).toMatch(/path "about" is used by two pages/);
  });

  it("refuses a key used on two pages and names the key and both pages", () => {
    const p = siteBuildInputProblems(spec([page("index", [sec("A", "intro")]), page("contact", [sec("B", "intro")])]));
    expect(p).toHaveLength(1);
    expect(p[0]).toMatch(/key "intro"/);
    expect(p[0]).toMatch(/"index"/);
    expect(p[0]).toMatch(/"contact"/);
  });

  it("refuses a key used twice on one page and names the page", () => {
    const p = siteBuildInputProblems(spec([page("index", [sec("A", "intro"), sec("B", "intro")])]));
    expect(p[0]).toMatch(/key "intro" is used twice on page "index"/);
  });

  it("counts the shared header and footer against the 24 sections of a page", () => {
    const full = Array.from({ length: 23 }, (_, i) => sec(`S${i}`));
    expect(siteBuildInputProblems(spec([page("index", full)], { header: { html: "<nav>x</nav>" } }))).toEqual([]);
    const p = siteBuildInputProblems(spec([page("index", full)], { header: { html: "<nav>x</nav>" }, footer: { html: "<p>f</p>" } }));
    expect(p[0]).toMatch(/page "index" has 25 sections with the shared header and footer; at most 24/);
  });
});

describe("shared header and footer (decision 6)", () => {
  it("are optional { html } fragments with the section limit, in the spec and the build_site input", () => {
    const base = { title: "S", palette: [], fontItemIds: [], pages: [page("index", [sec("A")])] };
    expect(SiteSpecSchema.safeParse({ ...base, header: { html: "<nav></nav>" }, footer: { html: "<p>f</p>" } }).success).toBe(true);
    expect(SiteSpecSchema.safeParse({ ...base, header: { html: "x".repeat(40_001) } }).success).toBe(false);
    expect(SiteSpecSchema.safeParse({ ...base, header: { html: "<nav></nav>", key: "h" } }).success).toBe(false);
    expect(SiteSpecSchema.safeParse({ ...base, footer: { html: "" } }).success).toBe(false);
    const tool = SITE_MAKER_TOOL_INPUTS.build_site;
    expect(tool.safeParse({ title: "S", pages: base.pages, header: { html: "<nav></nav>" }, footer: { html: "<p>f</p>" } }).success).toBe(true);
    expect(tool.safeParse({ title: "S", pages: base.pages, header: { html: "x".repeat(40_001) } }).success).toBe(false);
  });
});

describe("anchor ids (decision 5)", () => {
  it("allows id only in the anchor- namespace", () => {
    expect((SITE_ALLOWED_ATTRS as readonly string[]).includes("id")).toBe(true);
    for (const ok of ["anchor-a", "anchor-contact-form", `anchor-${"a".repeat(32)}`]) expect(SITE_ANCHOR_ID.test(ok), ok).toBe(true);
    for (const bad of ["anchor-", "anchor--x", "Anchor-x", "anchor-X", "contact", "anchor-x y", `anchor-${"a".repeat(33)}`, "anchor-x\n", "section-1"]) expect(SITE_ANCHOR_ID.test(bad), bad).toBe(false);
  });
});
